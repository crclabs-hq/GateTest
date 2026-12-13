'use strict';

/**
 * Pure ESTree AST evaluation, binding collection, live-branch traversal, and
 * local function classification for JS/TS auth guard analysis (KI #238 items 2 & 6).
 */

const { walkAst, FN_TYPES } = require('./ast-walk');
const { AUTH_MIDDLEWARE, AUTH_HEURISTIC_RE } = require('./auth-signal-vocabulary');

const MAX_ALIAS_HOPS = 8;
const TREE_WALK_OPTS = { dedupe: false };
const AUTH_MIDDLEWARE_SET = new Set(AUTH_MIDDLEWARE);
const ROUTE_METHODS = new Set(['use', 'get', 'post', 'put', 'patch', 'delete', 'all', 'route']);
const DENY_STATUS_CODES = new Set([401, 403]);
const DENY_CALLEE_NAMES = new Set(['status', 'sendStatus', 'code', 'json', 'text', 'send', 'end', 'throw', 'Response', 'NextResponse']);
const REJECT_CALLEE_NAMES = new Set(['redirect', 'reject', 'abort', 'unauthorized', 'forbidden']);
const BENIGN_LOG_NAMES = new Set(['log', 'info', 'warn', 'error', 'debug', 'trace']);
const AUTH_CALL_NAMES = new Set(['auth', 'authn', 'authz']);
const NON_REJECT_NEXT_STRINGS = new Set(['route', 'router', '']);
const SESSION_AUTH_IDENTIFIERS = new Set([
  'getSession', 'getServerSession', 'currentUser', 'getAuth', 'useAuth', 'verifyJwt',
  'requireSession', 'checkPwCookie', 'verifySignature', 'verifyHmac', 'authenticateApiKey',
  'getAdminUser', 'createServerComponentClient', 'createRouteHandlerClient',
]);
const AUTH_SIGNAL_WORDS = new Set([
  'auth', 'authn', 'authz', 'authorized', 'authorised', 'authenticated', 'unauthenticated',
  'user', 'session', 'admin', 'role', 'roles', 'perm', 'permission', 'permissions',
  'token', 'jwt', 'bearer', 'cookie', 'cookies', 'authorization', 'headers', 'header',
  'principal', 'acl', 'credential', 'credentials', 'identity', 'tenant', 'owner',
  'member', 'actor', 'scope', 'scopes', 'apikey', 'secret', 'signature', 'hmac',
  'forbidden', 'unauthorized', 'unauthorised',
]);

const unwrapExpr = (n) => (n && (n.type === 'ChainExpression' || n.type === 'AwaitExpression')
  ? unwrapExpr(n.expression || n.argument) : n);

const propNameOf = (m) => {
  if (!m || m.type !== 'MemberExpression') return null;
  if (!m.computed) return m.property && m.property.type === 'Identifier' ? m.property.name : null;
  return m.property && m.property.type === 'Literal' && typeof m.property.value === 'string' ? m.property.value : null;
};

const propKeyName = (prop) => {
  if (!prop || prop.type !== 'Property') return null;
  if (!prop.computed && prop.key && prop.key.type === 'Identifier') return prop.key.name;
  return prop.key && prop.key.type === 'Literal' && typeof prop.key.value === 'string' ? prop.key.value : null;
};

const isGuardIdentifier = (name) => Boolean(name && (AUTH_MIDDLEWARE_SET.has(name) || AUTH_HEURISTIC_RE.test(name) || SESSION_AUTH_IDENTIFIERS.has(name)));

function hasAuthSignalWord(name) {
  if (!name || typeof name !== 'string') return false;
  if (AUTH_SIGNAL_WORDS.has(name.toLowerCase())) return true;
  let start = 0;
  for (let i = 1; i <= name.length; i += 1) {
    const c = i < name.length ? name.charCodeAt(i) : 0;
    const prev = name.charCodeAt(i - 1);
    const isSep = c === 95 || c === 45 || c === 0;
    const isCamel = c >= 65 && c <= 90 && prev >= 97 && prev <= 122;
    if (isSep || isCamel) {
      if (i > start && AUTH_SIGNAL_WORDS.has(name.slice(start, i).toLowerCase())) return true;
      start = isSep ? i + 1 : i;
    }
  }
  return false;
}

const externalMemberGuard = (n) => {
  if (!n || n.type !== 'MemberExpression' || !n.object || n.object.type !== 'Identifier') return null;
  const prop = propNameOf(n);
  if (n.object.name === 'passport' && prop === 'authenticate') return 'passport.authenticate';
  return n.object.name === 'jwt' && prop === 'verify' ? 'jwt.verify' : null;
};

const staticTemplateText = (node) => {
  if (!node || node.type !== 'TemplateLiteral' || (node.expressions && node.expressions.length > 0)) return null;
  return (node.quasis || []).map((q) => (q && q.value ? (q.value.cooked != null ? q.value.cooked : q.value.raw) : '')).join('');
};

const isPromiseResolveCall = (n) => {
  const e = unwrapExpr(n);
  return Boolean(e && e.type === 'CallExpression' && e.callee && e.callee.type === 'MemberExpression'
    && e.callee.object && e.callee.object.type === 'Identifier' && e.callee.object.name === 'Promise' && propNameOf(e.callee) === 'resolve');
};

const isVoidOrUndef = (n) => {
  const e = unwrapExpr(n);
  return Boolean(e && ((e.type === 'Identifier' && e.name === 'undefined') || (e.type === 'UnaryExpression' && e.operator === 'void')));
};

const isBenignLogCall = (callNode) => {
  const c = unwrapExpr(callNode && callNode.callee);
  if (!c) return false;
  return c.type === 'Identifier'
    ? BENIGN_LOG_NAMES.has(c.name)
    : c.type === 'MemberExpression' && c.object && c.object.type === 'Identifier' && (c.object.name === 'console' || c.object.name === 'logger');
};

const isPathPrefixArg = (n) => {
  const e = unwrapExpr(n);
  if (!e) return false;
  return e.type === 'Literal' ? (typeof e.value === 'string' || Boolean(e.regex)) : (e.type === 'TemplateLiteral' || e.type === 'ArrayExpression');
};

function isAlwaysTruthyLiteral(node, deadSet, truthySet, truthyFns, depth = 0) {
  const e = unwrapExpr(node);
  if (!e || depth > MAX_ALIAS_HOPS) return false;
  if (e.type === 'Literal') return Boolean(e.value);
  if (e.type === 'ObjectExpression' || e.type === 'ArrayExpression') return true;
  if (e.type === 'Identifier') return Boolean(truthySet && truthySet.has(e.name));
  if (e.type === 'TemplateLiteral') {
    const hasQuasi = (e.quasis || []).some((q) => Boolean(q && q.value && ((q.value.cooked != null ? q.value.cooked : q.value.raw) || '').length > 0));
    return hasQuasi || (e.expressions || []).some((ex) => isAlwaysTruthyLiteral(ex, deadSet, truthySet, truthyFns, depth + 1));
  }
  if (e.type === 'UnaryExpression' && e.operator === '!') return isDeadExprAst(e.argument, deadSet, truthySet, truthyFns, depth + 1);
  if (e.type === 'CallExpression') {
    const c = unwrapExpr(e.callee);
    if (c && c.type === 'Identifier') {
      if (c.name === 'Boolean') return e.arguments.length > 0 && isAlwaysTruthyLiteral(e.arguments[0], deadSet, truthySet, truthyFns, depth + 1);
      if (truthyFns && truthyFns.has(c.name)) return true;
    } else if (isPromiseResolveCall(e)) {
      return e.arguments.length > 0 && isAlwaysTruthyLiteral(e.arguments[0], deadSet, truthySet, truthyFns, depth + 1);
    }
  }
  if (e.type === 'LogicalExpression') {
    if (e.operator === '||') return isAlwaysTruthyLiteral(e.left, deadSet, truthySet, truthyFns, depth + 1) || isAlwaysTruthyLiteral(e.right, deadSet, truthySet, truthyFns, depth + 1);
    if (e.operator === '&&') return isAlwaysTruthyLiteral(e.left, deadSet, truthySet, truthyFns, depth + 1) && isAlwaysTruthyLiteral(e.right, deadSet, truthySet, truthyFns, depth + 1);
  }
  if (e.type === 'ConditionalExpression') {
    if (isAlwaysTruthyLiteral(e.test, deadSet, truthySet, truthyFns, depth + 1)) return isAlwaysTruthyLiteral(e.consequent, deadSet, truthySet, truthyFns, depth + 1);
    if (isDeadExprAst(e.test, deadSet, truthySet, truthyFns, depth + 1)) return isAlwaysTruthyLiteral(e.alternate, deadSet, truthySet, truthyFns, depth + 1);
  }
  return false;
}

/** True iff an ESTree expression is statically dead (always falsy). */
function isDeadExprAst(node, deadSet, truthySet, truthyFns, depth = 0) {
  const e = unwrapExpr(node);
  if (!e || depth > MAX_ALIAS_HOPS) return false;
  if (e.type === 'Literal') return e.value === false || e.value === 0 || e.value === null || e.value === '';
  if (e.type === 'TemplateLiteral') return staticTemplateText(e) === '';
  if (e.type === 'Identifier') return e.name === 'undefined' || Boolean(deadSet && deadSet.has(e.name));
  if (e.type === 'UnaryExpression') {
    if (e.operator === 'void') return true;
    return e.operator === '!' && isAlwaysTruthyLiteral(e.argument, deadSet, truthySet, truthyFns, depth + 1);
  }
  if (e.type === 'CallExpression' && e.callee && e.callee.type === 'Identifier' && e.callee.name === 'Boolean') {
    return e.arguments.length === 0 || isDeadExprAst(e.arguments[0], deadSet, truthySet, truthyFns, depth + 1);
  }
  if (e.type === 'LogicalExpression') {
    if (e.operator === '&&') return isDeadExprAst(e.left, deadSet, truthySet, truthyFns, depth + 1) || isDeadExprAst(e.right, deadSet, truthySet, truthyFns, depth + 1);
    if (e.operator === '||') return isDeadExprAst(e.left, deadSet, truthySet, truthyFns, depth + 1) && isDeadExprAst(e.right, deadSet, truthySet, truthyFns, depth + 1);
  }
  if (e.type === 'ConditionalExpression') {
    if (isAlwaysTruthyLiteral(e.test, deadSet, truthySet, truthyFns, depth + 1)) return isDeadExprAst(e.consequent, deadSet, truthySet, truthyFns, depth + 1);
    if (isDeadExprAst(e.test, deadSet, truthySet, truthyFns, depth + 1)) return isDeadExprAst(e.alternate, deadSet, truthySet, truthyFns, depth + 1);
  }
  return false;
}

function unwrapLiveExpr(node, deadSet, truthySet, truthyFns, depth = 0) {
  const e = unwrapExpr(node);
  if (!e || depth > MAX_ALIAS_HOPS) return e;
  if (e.type === 'ConditionalExpression') {
    if (isDeadExprAst(e.test, deadSet, truthySet, truthyFns, depth + 1)) return unwrapLiveExpr(e.alternate, deadSet, truthySet, truthyFns, depth + 1);
    if (isAlwaysTruthyLiteral(e.test, deadSet, truthySet, truthyFns, depth + 1)) return unwrapLiveExpr(e.consequent, deadSet, truthySet, truthyFns, depth + 1);
  }
  if (e.type === 'LogicalExpression') {
    if (e.operator === '&&' && isAlwaysTruthyLiteral(e.left, deadSet, truthySet, truthyFns, depth + 1)) return unwrapLiveExpr(e.right, deadSet, truthySet, truthyFns, depth + 1);
    if (e.operator === '&&' && isDeadExprAst(e.left, deadSet, truthySet, truthyFns, depth + 1)) return unwrapLiveExpr(e.left, deadSet, truthySet, truthyFns, depth + 1);
    if (e.operator === '||' && isDeadExprAst(e.left, deadSet, truthySet, truthyFns, depth + 1)) return unwrapLiveExpr(e.right, deadSet, truthySet, truthyFns, depth + 1);
    if (e.operator === '||' && isAlwaysTruthyLiteral(e.left, deadSet, truthySet, truthyFns, depth + 1)) return unwrapLiveExpr(e.left, deadSet, truthySet, truthyFns, depth + 1);
  }
  return e;
}

function isNonRejectNextArg(arg, deadSet, truthySet, truthyFns, nonRejectVars) {
  if (!arg) return true;
  const e = unwrapLiveExpr(arg, deadSet, truthySet, truthyFns);
  if (!e || isDeadExprAst(e, deadSet, truthySet, truthyFns)) return true;
  if (e.type === 'Literal' && typeof e.value === 'string' && NON_REJECT_NEXT_STRINGS.has(e.value)) return true;
  if (e.type === 'TemplateLiteral' && NON_REJECT_NEXT_STRINGS.has(staticTemplateText(e))) return true;
  return Boolean(e.type === 'Identifier' && nonRejectVars && nonRejectVars.has(e.name));
}

function isPassThroughNextCall(node, deadSet, truthySet, truthyFns, nonRejectVars) {
  const e = unwrapLiveExpr(node, deadSet, truthySet, truthyFns);
  if (!e || e.type !== 'CallExpression' || !e.callee || e.callee.type !== 'Identifier' || e.callee.name !== 'next') return false;
  return e.arguments.length === 0 || isNonRejectNextArg(e.arguments[0], deadSet, truthySet, truthyFns, nonRejectVars);
}

function isRejectCall(callNode, deadSet, truthySet, truthyFns, nonRejectVars) {
  const c = unwrapExpr(callNode && callNode.callee);
  if (!c) return false;
  if (c.type === 'Identifier') {
    if (c.name === 'next') return callNode.arguments.length > 0 && !isNonRejectNextArg(callNode.arguments[0], deadSet, truthySet, truthyFns, nonRejectVars);
    return REJECT_CALLEE_NAMES.has(c.name);
  }
  return REJECT_CALLEE_NAMES.has(propNameOf(c));
}

/** Collect dead/truthy bindings, local functions (incl. destructured & mutated), and non-reject string constants in O(N). */
function collectProgramBindings(program) {
  const declCounts = new Map(), mutated = new Set(), declarators = [], fnDecls = [], mutatedFns = new Map(), mutatedIdAssigns = [], objLits = new Map(), deferredDestructures = [];
  const bump = (name) => declCounts.set(name, (declCounts.get(name) || 0) + 1);
  const addPattern = (id, init, kind) => {
    if (!id || !init) return;
    if (id.type === 'ObjectPattern' && init.type === 'ObjectExpression') {
      const props = new Map();
      for (const p of init.properties || []) { const k = propKeyName(p); if (k) props.set(k, p.value); }
      for (const p of id.properties || []) {
        const k = propKeyName(p);
        const isDef = p && p.value && p.value.type === 'AssignmentPattern' && p.value.left && p.value.left.type === 'Identifier';
        const local = isDef ? p.value.left.name : (p && p.value && p.value.type === 'Identifier' ? p.value.name : null);
        const val = k && props.has(k) ? props.get(k) : (isDef ? p.value.right : null);
        if (k && local && val) {
          bump(local);
          declarators.push({ name: local, kind, init: val });
          if (FN_TYPES.has(val.type)) fnDecls.push([local, val]);
        }
      }
    } else if (id.type === 'ArrayPattern' && init.type === 'ArrayExpression') {
      (id.elements || []).forEach((el, idx) => {
        const val = init.elements && init.elements[idx];
        if (el && el.type === 'Identifier' && val) {
          bump(el.name);
          declarators.push({ name: el.name, kind, init: val });
          if (FN_TYPES.has(val.type)) fnDecls.push([el.name, val]);
        }
      });
    }
  };
  walkAst(program, (node) => {
    if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations || []) {
        if (!d || !d.id) continue;
        if (d.id.type === 'Identifier') {
          bump(d.id.name);
          declarators.push({ name: d.id.name, kind: node.kind, init: d.init });
          if (d.init && FN_TYPES.has(d.init.type)) fnDecls.push([d.id.name, d.init]);
          else if (d.init && d.init.type === 'ObjectExpression') objLits.set(d.id.name, d.init);
        } else if (d.id.type === 'ObjectPattern' && d.init && d.init.type === 'Identifier') {
          deferredDestructures.push({ id: d.id, ref: d.init.name, kind: node.kind });
        } else {
          addPattern(d.id, d.init, node.kind);
        }
      }
    } else if (node.type === 'FunctionDeclaration' && node.id && node.id.type === 'Identifier') {
      bump(node.id.name);
      fnDecls.push([node.id.name, node]);
    } else if (node.type === 'AssignmentExpression' && node.left && node.left.type === 'Identifier') {
      mutated.add(node.left.name);
      if (node.right && FN_TYPES.has(node.right.type)) {
        if (!mutatedFns.has(node.left.name)) mutatedFns.set(node.left.name, []);
        mutatedFns.get(node.left.name).push(node.right);
      } else if (node.right && node.right.type === 'Identifier') {
        mutatedIdAssigns.push([node.left.name, node.right.name]);
      }
    } else if ((node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left && node.left.type === 'Identifier') {
      mutated.add(node.left.name);
    } else if (node.type === 'UpdateExpression' && node.argument && node.argument.type === 'Identifier') {
      mutated.add(node.argument.name);
    }
  }, TREE_WALK_OPTS);
  for (const { id, ref, kind } of deferredDestructures) {
    if (objLits.has(ref) && (declCounts.get(ref) || 0) <= 1 && !mutated.has(ref)) addPattern(id, objLits.get(ref), kind);
  }
  const dead = new Set(), truthy = new Set(), nonRejectVars = new Set(), edges = [];
  const isSingle = (name, kind) => kind === 'const' || ((declCounts.get(name) || 0) <= 1 && !mutated.has(name));
  for (const { name, kind, init } of declarators) {
    if (!init || !isSingle(name, kind)) continue;
    if (isDeadExprAst(init, dead, truthy)) dead.add(name);
    else if (isAlwaysTruthyLiteral(init, dead, truthy)) truthy.add(name);
    else if (init.type === 'Identifier') edges.push([name, init.name]);
    const txt = init.type === 'Literal' && typeof init.value === 'string' ? init.value : staticTemplateText(init);
    if (txt !== null && NON_REJECT_NEXT_STRINGS.has(txt)) nonRejectVars.add(name);
  }
  const localFnNodes = new Map();
  for (const [name, fn] of fnDecls) {
    if ((declCounts.get(name) || 0) <= 1 && !mutated.has(name)) localFnNodes.set(name, fn);
    else {
      if (!mutatedFns.has(name)) mutatedFns.set(name, []);
      mutatedFns.get(name).push(fn);
    }
  }
  for (let hop = 0; hop < MAX_ALIAS_HOPS && edges.length > 0; hop += 1) {
    let changed = false;
    for (const [lhs, rhs] of edges) {
      if (!dead.has(lhs) && dead.has(rhs)) { dead.add(lhs); changed = true; }
      if (!truthy.has(lhs) && truthy.has(rhs)) { truthy.add(lhs); changed = true; }
      if (!nonRejectVars.has(lhs) && nonRejectVars.has(rhs)) { nonRejectVars.add(lhs); changed = true; }
      if (!localFnNodes.has(lhs) && localFnNodes.has(rhs) && (declCounts.get(lhs) || 0) <= 1 && !mutated.has(lhs)) {
        localFnNodes.set(lhs, localFnNodes.get(rhs)); changed = true;
      }
    }
    if (!changed) break;
  }
  for (const [lhs, rhs] of mutatedIdAssigns) {
    if (localFnNodes.has(rhs)) {
      if (!mutatedFns.has(lhs)) mutatedFns.set(lhs, []);
      mutatedFns.get(lhs).push(localFnNodes.get(rhs));
    }
  }
  return { dead, truthy, nonRejectVars, localFnNodes, mutatedFns };
}

/** Walk ESTree skipping dead branches of IfStatement, ConditionalExpression, and short-circuited LogicalExpression. */
function walkLiveAst(root, deadSet, visitor, truthySet, truthyFns) {
  walkAst(root, (node, parent, parentKey) => {
    if (node.type === 'IfStatement') {
      if (isDeadExprAst(node.test, deadSet, truthySet, truthyFns)) {
        if (node.alternate) walkLiveAst(node.alternate, deadSet, visitor, truthySet, truthyFns);
        return false;
      }
      if (isAlwaysTruthyLiteral(node.test, deadSet, truthySet, truthyFns)) {
        if (visitor(node, parent, parentKey) !== false) {
          walkLiveAst(node.test, deadSet, visitor, truthySet, truthyFns);
          walkLiveAst(node.consequent, deadSet, visitor, truthySet, truthyFns);
        }
        return false;
      }
    } else if (node.type === 'ConditionalExpression') {
      if (isDeadExprAst(node.test, deadSet, truthySet, truthyFns)) {
        if (visitor(node, parent, parentKey) !== false) {
          walkLiveAst(node.test, deadSet, visitor, truthySet, truthyFns);
          walkLiveAst(node.alternate, deadSet, visitor, truthySet, truthyFns);
        }
        return false;
      }
      if (isAlwaysTruthyLiteral(node.test, deadSet, truthySet, truthyFns)) {
        if (visitor(node, parent, parentKey) !== false) {
          walkLiveAst(node.test, deadSet, visitor, truthySet, truthyFns);
          walkLiveAst(node.consequent, deadSet, visitor, truthySet, truthyFns);
        }
        return false;
      }
    } else if (node.type === 'LogicalExpression') {
      const skipRight = (node.operator === '&&' && isDeadExprAst(node.left, deadSet, truthySet, truthyFns))
        || (node.operator === '||' && isAlwaysTruthyLiteral(node.left, deadSet, truthySet, truthyFns));
      if (skipRight) {
        if (visitor(node, parent, parentKey) !== false) walkLiveAst(node.left, deadSet, visitor, truthySet, truthyFns);
        return false;
      }
    }
    return visitor(node, parent, parentKey);
  }, TREE_WALK_OPTS);
}

function containsDenyCode(node, deadSet, truthySet, truthyFns) {
  if (!node) return false;
  let found = false;
  walkLiveAst(node, deadSet, (cur) => {
    if (found || (cur !== node && FN_TYPES.has(cur.type))) return false;
    if (cur.type === 'Literal' && DENY_STATUS_CODES.has(cur.value)) { found = true; return false; }
    return true;
  }, truthySet, truthyFns);
  return found;
}

function exprHasDenyCall(node, deadSet, truthySet, truthyFns) {
  if (!node) return false;
  let found = false;
  walkLiveAst(node, deadSet, (cur) => {
    if (found || (cur !== node && FN_TYPES.has(cur.type))) return false;
    if (cur.type === 'CallExpression' || cur.type === 'NewExpression') {
      const c = unwrapExpr(cur.callee);
      const name = c && c.type === 'Identifier' ? c.name : propNameOf(c);
      if (name && DENY_CALLEE_NAMES.has(name) && cur.arguments.some((a) => containsDenyCode(a, deadSet, truthySet, truthyFns))) {
        found = true;
        return false;
      }
    }
    return true;
  }, truthySet, truthyFns);
  return found;
}

function isDenyStatement(stmt, deadSet, truthySet, truthyFns) {
  if (!stmt) return false;
  if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement') return containsDenyCode(stmt.argument, deadSet, truthySet, truthyFns);
  if (stmt.type === 'ExpressionStatement') return exprHasDenyCall(stmt.expression, deadSet, truthySet, truthyFns);
  return stmt.type === 'VariableDeclaration' && (stmt.declarations || []).some((d) => d && d.init && exprHasDenyCall(d.init, deadSet, truthySet, truthyFns));
}

function subtreeHasLiveDeny(node, deadSet, truthySet, truthyFns) {
  if (!node) return false;
  let found = false;
  walkLiveAst(node, deadSet, (cur) => {
    if (found || (cur !== node && FN_TYPES.has(cur.type))) return false;
    if (isDenyStatement(cur, deadSet, truthySet, truthyFns)) { found = true; return false; }
    return true;
  }, truthySet, truthyFns);
  return found;
}

function isUnconditionalExitStmt(stmt, deadSet, truthySet, truthyFns, nonRejectVars) {
  if (!stmt) return false;
  if (stmt.type === 'BlockStatement') {
    return (stmt.body || []).some((s) => s && s.type !== 'FunctionDeclaration' && isUnconditionalExitStmt(s, deadSet, truthySet, truthyFns, nonRejectVars));
  }
  if (stmt.type === 'ReturnStatement') return !containsDenyCode(stmt.argument, deadSet, truthySet, truthyFns);
  if (stmt.type === 'ExpressionStatement') return isPassThroughNextCall(stmt.expression, deadSet, truthySet, truthyFns, nonRejectVars);
  if (stmt.type === 'IfStatement') {
    if (isAlwaysTruthyLiteral(stmt.test, deadSet, truthySet, truthyFns)) return isUnconditionalExitStmt(stmt.consequent, deadSet, truthySet, truthyFns, nonRejectVars);
    if (isDeadExprAst(stmt.test, deadSet, truthySet, truthyFns)) return Boolean(stmt.alternate && isUnconditionalExitStmt(stmt.alternate, deadSet, truthySet, truthyFns, nonRejectVars));
    return Boolean(stmt.alternate && isUnconditionalExitStmt(stmt.consequent, deadSet, truthySet, truthyFns, nonRejectVars)
      && isUnconditionalExitStmt(stmt.alternate, deadSet, truthySet, truthyFns, nonRejectVars));
  }
  return false;
}

/** Classify a local function body via AST: deny/reject/auth-signal enforcement vs pass-through/always-truthy stub. */
function classifyLocalFn(fnNode, deadSet, truthySet, truthyFns, nonRejectVars) {
  const body = fnNode && fnNode.body;
  const calledIds = new Set();
  if (!body) return { hasDeny: false, hasReject: false, alwaysTruthy: false, isStub: true, hasPredicateReturn: false, hasAuthRead: false, delegatesExternal: false, calledIds };
  const stmts = body.type === 'BlockStatement' ? (body.body || []) : [{ type: 'ReturnStatement', argument: body }];
  let hasDeny = false, hasReject = false, hasNonBenignCall = false, delegatesExternal = false;
  let hasReturn = false, allReturnsTruthy = true, hasPredicateReturn = false, hasAuthRead = false, seenUncondExit = false;
  const scan = (root, inTry) => walkLiveAst(root, deadSet, (cur) => {
    if (cur !== root && FN_TYPES.has(cur.type)) return false;
    if (cur.type === 'TryStatement' && cur.handler) {
      scan(cur.block, true); scan(cur.handler, inTry); if (cur.finalizer) scan(cur.finalizer, inTry); return false;
    }
    if (cur.type === 'Identifier' && hasAuthSignalWord(cur.name)) hasAuthRead = true;
    else if (cur.type === 'MemberExpression' && hasAuthSignalWord(propNameOf(cur))) hasAuthRead = true;
    if (isDenyStatement(cur, deadSet, truthySet, truthyFns)) { hasDeny = true; hasReject = true; }
    if (cur.type === 'ThrowStatement' && !inTry) hasReject = true;
    if (cur.type === 'CallExpression') {
      if (isRejectCall(cur, deadSet, truthySet, truthyFns, nonRejectVars)) hasReject = true;
      const c = unwrapExpr(cur.callee);
      const truthyCall = Boolean(c && c.type === 'Identifier' && truthyFns && truthyFns.has(c.name));
      if (c && c.type === 'Identifier') {
        calledIds.add(c.name);
        if (AUTH_CALL_NAMES.has(c.name)) { delegatesExternal = true; hasAuthRead = true; }
        if (isGuardIdentifier(c.name)) hasAuthRead = true;
      } else if (externalMemberGuard(c)) { delegatesExternal = true; hasAuthRead = true; }
      const staticBool = c && c.type === 'Identifier' && c.name === 'Boolean'
        && (cur.arguments.length === 0 || isAlwaysTruthyLiteral(cur.arguments[0], deadSet, truthySet, truthyFns) || isDeadExprAst(cur.arguments[0], deadSet, truthySet, truthyFns));
      if (!isPassThroughNextCall(cur, deadSet, truthySet, truthyFns, nonRejectVars) && !isBenignLogCall(cur) && !isPromiseResolveCall(cur) && !staticBool && !truthyCall) hasNonBenignCall = true;
    }
    if (cur.type === 'ReturnStatement') {
      hasReturn = true;
      const arg = unwrapLiveExpr(cur.argument, deadSet, truthySet, truthyFns);
      const emptyResolve = isPromiseResolveCall(arg) && arg.arguments.length === 0;
      if (!(arg && isAlwaysTruthyLiteral(arg, deadSet, truthySet, truthyFns))) {
        allReturnsTruthy = false;
        if (arg && !isPassThroughNextCall(arg, deadSet, truthySet, truthyFns, nonRejectVars) && !isVoidOrUndef(arg) && !emptyResolve) hasPredicateReturn = true;
      }
    }
    return true;
  }, truthySet, truthyFns);
  for (const stmt of stmts) {
    if (!stmt || stmt.type === 'FunctionDeclaration') continue;
    if (seenUncondExit) break;
    scan(stmt, false);
    if (isUnconditionalExitStmt(stmt, deadSet, truthySet, truthyFns, nonRejectVars)) seenUncondExit = true;
  }
  const alwaysTruthy = !hasReject && !hasNonBenignCall && hasReturn && allReturnsTruthy && seenUncondExit;
  const isStub = alwaysTruthy || (!hasReject && !hasNonBenignCall && !hasPredicateReturn);
  return { hasDeny, hasReject, alwaysTruthy, isStub, hasPredicateReturn, hasAuthRead, delegatesExternal, calledIds };
}

module.exports = {
  MAX_ALIAS_HOPS, TREE_WALK_OPTS, ROUTE_METHODS, AUTH_CALL_NAMES,
  unwrapExpr, propNameOf, isGuardIdentifier, externalMemberGuard, isPathPrefixArg,
  isAlwaysTruthyLiteral, isDeadExprAst, collectProgramBindings, walkLiveAst,
  containsDenyCode, isDenyStatement, subtreeHasLiveDeny, isUnconditionalExitStmt, classifyLocalFn,
};
