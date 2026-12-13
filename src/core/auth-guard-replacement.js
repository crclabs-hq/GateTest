'use strict';

/**
 * Canonical engine rules for JS/TS auth guard removal, rename-weakening, &
 * replacement (KI #238 items 2 & 6): applied middleware, deny helpers,
 * unreachable guards, dead-condition & always-truthy-stub folding, and
 * renamed/neutered local auth guard verification.
 */

const { walkAst, walkAstSome, FN_TYPES } = require('./ast-walk');
const { parseGuardAst, blankDeadIfsInSource } = require('./auth-guard-parse');
const { stripStringsAndComments } = require('./source-strip');
const { AUTH_MIDDLEWARE, AUTH_HEURISTIC_RE } = require('./auth-signal-vocabulary');

const MAX_ALIAS_HOPS = 8;
const TREE_WALK_OPTS = { dedupe: false };
const SHALLOW_WALK_OPTS = { dedupe: false, skipNestedFns: true };
const AUTH_MIDDLEWARE_SET = new Set(AUTH_MIDDLEWARE);
const ROUTE_METHODS = new Set(['use', 'get', 'post', 'put', 'patch', 'delete', 'all', 'route']);
const DENY_STATUS_CODES = new Set([401, 403]);
const DENY_CALLEE_NAMES = new Set(['status', 'sendStatus', 'code', 'json', 'text', 'send', 'end', 'throw', 'Response', 'NextResponse']);
const REJECT_CALLEE_NAMES = new Set(['redirect', 'reject', 'abort', 'unauthorized', 'forbidden']);
const BENIGN_LOG_NAMES = new Set(['log', 'info', 'warn', 'error', 'debug', 'trace']);
const AUTH_CALL_NAMES = new Set(['auth', 'authn', 'authz']);
const SESSION_AUTH_IDENTIFIERS = new Set([
  'getSession', 'getServerSession', 'currentUser', 'getAuth', 'useAuth', 'verifyJwt',
  'requireSession', 'checkPwCookie', 'verifySignature', 'verifyHmac', 'authenticateApiKey',
  'getAdminUser', 'createServerComponentClient', 'createRouteHandlerClient',
]);

const unwrapExpr = (n) => (n && (n.type === 'ChainExpression' || n.type === 'AwaitExpression')
  ? unwrapExpr(n.expression || n.argument) : n);
const propNameOf = (m) => {
  if (!m || m.type !== 'MemberExpression') return null;
  if (!m.computed) return m.property && m.property.type === 'Identifier' ? m.property.name : null;
  return m.property && m.property.type === 'Literal' && typeof m.property.value === 'string' ? m.property.value : null;
};
const isGuardIdentifier = (name) => Boolean(name && (AUTH_MIDDLEWARE_SET.has(name) || AUTH_HEURISTIC_RE.test(name) || SESSION_AUTH_IDENTIFIERS.has(name)));
const externalMemberGuard = (n) => {
  if (!n || n.type !== 'MemberExpression' || !n.object || n.object.type !== 'Identifier') return null;
  const prop = propNameOf(n);
  if (n.object.name === 'passport' && prop === 'authenticate') return 'passport.authenticate';
  return n.object.name === 'jwt' && prop === 'verify' ? 'jwt.verify' : null;
};
const isBareNextCall = (n) => {
  const e = unwrapExpr(n);
  return Boolean(e && e.type === 'CallExpression' && e.callee && e.callee.type === 'Identifier' && e.callee.name === 'next' && e.arguments.length === 0);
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
const isRejectCall = (callNode) => {
  const c = unwrapExpr(callNode && callNode.callee);
  if (!c) return false;
  if (c.type === 'Identifier') return (c.name === 'next' && callNode.arguments.length > 0) || REJECT_CALLEE_NAMES.has(c.name);
  return REJECT_CALLEE_NAMES.has(propNameOf(c));
};
const isPathPrefixArg = (n) => {
  const e = unwrapExpr(n);
  if (!e) return false;
  return e.type === 'Literal' ? (typeof e.value === 'string' || Boolean(e.regex)) : (e.type === 'TemplateLiteral' || e.type === 'ArrayExpression');
};

function isAlwaysTruthyLiteral(node, deadSet, truthyFns, depth = 0) {
  const e = unwrapExpr(node);
  if (!e || depth > MAX_ALIAS_HOPS) return false;
  if (e.type === 'Literal') return Boolean(e.value);
  if (e.type === 'ObjectExpression' || e.type === 'ArrayExpression') return true;
  if (e.type === 'UnaryExpression' && e.operator === '!') return isDeadExprAst(e.argument, deadSet, truthyFns, depth + 1);
  if (e.type === 'CallExpression') {
    const c = unwrapExpr(e.callee);
    if (c && c.type === 'Identifier') {
      if (c.name === 'Boolean') return e.arguments.length > 0 && isAlwaysTruthyLiteral(e.arguments[0], deadSet, truthyFns, depth + 1);
      if (truthyFns && truthyFns.has(c.name)) return true;
    } else if (isPromiseResolveCall(e)) {
      return e.arguments.length > 0 && isAlwaysTruthyLiteral(e.arguments[0], deadSet, truthyFns, depth + 1);
    }
  }
  if (e.type === 'LogicalExpression') {
    if (e.operator === '||') return isAlwaysTruthyLiteral(e.left, deadSet, truthyFns, depth + 1) || isAlwaysTruthyLiteral(e.right, deadSet, truthyFns, depth + 1);
    if (e.operator === '&&') return isAlwaysTruthyLiteral(e.left, deadSet, truthyFns, depth + 1) && isAlwaysTruthyLiteral(e.right, deadSet, truthyFns, depth + 1);
  }
  return false;
}

/** True iff an ESTree expression is statically dead (always falsy). */
function isDeadExprAst(node, deadSet, truthyFns, depth = 0) {
  const e = unwrapExpr(node);
  if (!e || depth > MAX_ALIAS_HOPS) return false;
  if (e.type === 'Literal') return e.value === false || e.value === 0 || e.value === null;
  if (e.type === 'Identifier') return e.name === 'undefined' || Boolean(deadSet && deadSet.has(e.name));
  if (e.type === 'UnaryExpression') {
    if (e.operator === 'void') return true;
    return e.operator === '!' && isAlwaysTruthyLiteral(e.argument, deadSet, truthyFns, depth + 1);
  }
  if (e.type === 'CallExpression' && e.callee && e.callee.type === 'Identifier' && e.callee.name === 'Boolean') {
    return e.arguments.length === 0 || isDeadExprAst(e.arguments[0], deadSet, truthyFns, depth + 1);
  }
  if (e.type === 'LogicalExpression') {
    if (e.operator === '&&') return isDeadExprAst(e.left, deadSet, truthyFns, depth + 1) || isDeadExprAst(e.right, deadSet, truthyFns, depth + 1);
    if (e.operator === '||') return isDeadExprAst(e.left, deadSet, truthyFns, depth + 1) && isDeadExprAst(e.right, deadSet, truthyFns, depth + 1);
  }
  return false;
}

/** Collect single-binding dead names (<=8 alias hops) and local functions in one O(N) pass. */
function collectProgramBindings(program) {
  const declCounts = new Map();
  const mutated = new Set();
  const declarators = [];
  const fnDecls = [];
  const bump = (name) => declCounts.set(name, (declCounts.get(name) || 0) + 1);
  walkAst(program, (node) => {
    if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations || []) {
        if (d && d.id && d.id.type === 'Identifier') {
          bump(d.id.name);
          declarators.push({ name: d.id.name, kind: node.kind, init: d.init });
          if (d.init && FN_TYPES.has(d.init.type)) fnDecls.push([d.id.name, d.init]);
        }
      }
    } else if (node.type === 'FunctionDeclaration' && node.id && node.id.type === 'Identifier') {
      bump(node.id.name);
      fnDecls.push([node.id.name, node]);
    } else if ((node.type === 'AssignmentExpression' || node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left && node.left.type === 'Identifier') {
      mutated.add(node.left.name);
    } else if (node.type === 'UpdateExpression' && node.argument && node.argument.type === 'Identifier') {
      mutated.add(node.argument.name);
    }
  }, TREE_WALK_OPTS);
  const dead = new Set();
  const edges = [];
  for (const { name, kind, init } of declarators) {
    if (!init || (kind !== 'const' && ((declCounts.get(name) || 0) > 1 || mutated.has(name)))) continue;
    if (isDeadExprAst(init, dead)) dead.add(name);
    else if (init.type === 'Identifier') edges.push([name, init.name]);
  }
  const localFnNodes = new Map();
  for (const [name, fn] of fnDecls) if ((declCounts.get(name) || 0) <= 1 && !mutated.has(name)) localFnNodes.set(name, fn);
  for (let hop = 0; hop < MAX_ALIAS_HOPS && edges.length > 0; hop += 1) {
    let changed = false;
    for (const [lhs, rhs] of edges) {
      if (!dead.has(lhs) && dead.has(rhs)) { dead.add(lhs); changed = true; }
      if (!localFnNodes.has(lhs) && localFnNodes.has(rhs) && (declCounts.get(lhs) || 0) <= 1 && !mutated.has(lhs)) {
        localFnNodes.set(lhs, localFnNodes.get(rhs)); changed = true;
      }
    }
    if (!changed) break;
  }
  return { dead, localFnNodes };
}

const collectDeadBindingsAst = (program) => collectProgramBindings(program).dead;

/** Walk ESTree skipping the consequent of any `IfStatement` whose test is statically dead. */
function walkLiveAst(root, deadSet, visitor, truthyFns) {
  walkAst(root, (node, parent, parentKey) => {
    if (node.type === 'IfStatement' && isDeadExprAst(node.test, deadSet, truthyFns)) {
      if (node.alternate) walkLiveAst(node.alternate, deadSet, visitor, truthyFns);
      return false;
    }
    return visitor(node, parent, parentKey);
  }, TREE_WALK_OPTS);
}

const containsDenyCode = (node) => Boolean(node && walkAstSome(
  node, (cur) => cur.type === 'Literal' && DENY_STATUS_CODES.has(cur.value), SHALLOW_WALK_OPTS,
));
const exprHasDenyCall = (node) => Boolean(node && walkAstSome(node, (cur) => {
  if (cur.type !== 'CallExpression' && cur.type !== 'NewExpression') return false;
  const c = unwrapExpr(cur.callee);
  const name = c && c.type === 'Identifier' ? c.name : propNameOf(c);
  return Boolean(name && DENY_CALLEE_NAMES.has(name) && cur.arguments.some(containsDenyCode));
}, SHALLOW_WALK_OPTS));

function isDenyStatement(stmt) {
  if (!stmt) return false;
  if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement') return containsDenyCode(stmt.argument);
  if (stmt.type === 'ExpressionStatement') return exprHasDenyCall(stmt.expression);
  return stmt.type === 'VariableDeclaration' && (stmt.declarations || []).some((d) => d && d.init && exprHasDenyCall(d.init));
}

function subtreeHasLiveDeny(node, deadSet, truthyFns) {
  if (!node) return false;
  let found = false;
  walkLiveAst(node, deadSet, (cur) => {
    if (found || (cur !== node && FN_TYPES.has(cur.type))) return false;
    if (isDenyStatement(cur)) { found = true; return false; }
    return true;
  }, truthyFns);
  return found;
}

function isUnconditionalExitStmt(stmt, deadSet, truthyFns) {
  if (!stmt) return false;
  if (stmt.type === 'ReturnStatement') return !containsDenyCode(stmt.argument);
  if (stmt.type === 'ExpressionStatement') return isBareNextCall(stmt.expression);
  if (stmt.type === 'IfStatement' && isAlwaysTruthyLiteral(stmt.test, deadSet, truthyFns)) {
    const c = stmt.consequent;
    return c && c.type === 'BlockStatement'
      ? (c.body || []).some((s) => isUnconditionalExitStmt(s, deadSet, truthyFns))
      : isUnconditionalExitStmt(c, deadSet, truthyFns);
  }
  return false;
}

/** Classify a local function body via AST: deny/reject enforcement vs pass-through/always-truthy stub. */
function classifyLocalFn(fnNode, deadSet, truthyFns) {
  const body = fnNode && fnNode.body;
  const calledIds = new Set();
  if (!body) return { hasDeny: false, hasReject: false, alwaysTruthy: false, isStub: true, hasPredicateReturn: false, delegatesExternal: false, calledIds };
  const stmts = body.type === 'BlockStatement' ? (body.body || []) : [{ type: 'ReturnStatement', argument: body }];
  let hasDeny = false, hasReject = false, hasNonBenignCall = false, delegatesExternal = false;
  let hasReturn = false, allReturnsTruthy = true, hasPredicateReturn = false, seenUncondExit = false;
  const scan = (root, inTry) => walkLiveAst(root, deadSet, (cur) => {
    if (cur !== root && FN_TYPES.has(cur.type)) return false;
    if (cur.type === 'TryStatement' && cur.handler) {
      scan(cur.block, true); scan(cur.handler, inTry); if (cur.finalizer) scan(cur.finalizer, inTry); return false;
    }
    if (isDenyStatement(cur)) { hasDeny = true; hasReject = true; }
    if (cur.type === 'ThrowStatement' && !inTry) hasReject = true;
    if (cur.type === 'CallExpression') {
      if (isRejectCall(cur)) hasReject = true;
      const c = unwrapExpr(cur.callee);
      const truthyCall = Boolean(c && c.type === 'Identifier' && truthyFns && truthyFns.has(c.name));
      if (c && c.type === 'Identifier') {
        calledIds.add(c.name);
        if (AUTH_CALL_NAMES.has(c.name)) delegatesExternal = true;
      } else if (externalMemberGuard(c)) delegatesExternal = true;
      const staticBool = c && c.type === 'Identifier' && c.name === 'Boolean'
        && (cur.arguments.length === 0 || isAlwaysTruthyLiteral(cur.arguments[0], deadSet, truthyFns) || isDeadExprAst(cur.arguments[0], deadSet, truthyFns));
      if (!isBareNextCall(cur) && !isBenignLogCall(cur) && !isPromiseResolveCall(cur) && !staticBool && !truthyCall) hasNonBenignCall = true;
    }
    if (cur.type === 'ReturnStatement') {
      hasReturn = true;
      const arg = cur.argument;
      const emptyResolve = isPromiseResolveCall(arg) && arg.arguments.length === 0;
      if (!(arg && isAlwaysTruthyLiteral(arg, deadSet, truthyFns))) {
        allReturnsTruthy = false;
        if (arg && !isBareNextCall(arg) && !isVoidOrUndef(arg) && !emptyResolve) hasPredicateReturn = true;
      }
    }
    return true;
  }, truthyFns);
  for (const stmt of stmts) {
    if (!stmt || stmt.type === 'FunctionDeclaration') continue;
    if (seenUncondExit) break;
    scan(stmt, false);
    if (isUnconditionalExitStmt(stmt, deadSet, truthyFns)) seenUncondExit = true;
  }
  const alwaysTruthy = !hasReject && !hasNonBenignCall && hasReturn && allReturnsTruthy && seenUncondExit;
  const isStub = alwaysTruthy || (!hasReject && !hasNonBenignCall && !hasPredicateReturn);
  return { hasDeny, hasReject, alwaysTruthy, isStub, hasPredicateReturn, delegatesExternal, calledIds };
}

function collectGuardRefs(node, excludedFns, localEnforcers, outSet) {
  if (!node) return false;
  let found = false;
  walkAst(node, (cur) => {
    if (cur.type === 'Identifier') {
      if (excludedFns && excludedFns.has(cur.name)) return true;
      if ((localEnforcers && localEnforcers.has(cur.name)) || isGuardIdentifier(cur.name)) {
        found = true;
        if (outSet) outSet.add(cur.name);
      }
    } else if (externalMemberGuard(cur) === 'passport.authenticate') {
      found = true;
      if (outSet) outSet.add('passport.authenticate');
    } else if (cur.type === 'CallExpression' && cur.callee && cur.callee.type === 'Identifier' && AUTH_CALL_NAMES.has(cur.callee.name)) {
      found = true;
      if (outSet) outSet.add(`${cur.callee.name}(`);
    }
    return true;
  }, TREE_WALK_OPTS);
  return found;
}

/** Single-pass AST analysis of auth guards, local guard definitions, deny sites, unreachable guards, applied middleware, and deny helpers. */
function analyzeAuthGuardsAst(program) {
  const { dead: deadSet, localFnNodes } = collectProgramBindings(program);
  const localFns = new Map(), truthyFns = new Set(), stubFns = new Set();
  for (const [name, fn] of localFnNodes) {
    const info = classifyLocalFn(fn, deadSet);
    localFns.set(name, info);
    if (info.alwaysTruthy) truthyFns.add(name);
    if (info.isStub) stubFns.add(name);
  }
  const localEnforcers = new Set(), nonEnforcingLocalFns = new Set();
  for (const [name, info] of localFns) {
    let cur = info;
    if (truthyFns.size > 0 && !cur.alwaysTruthy && [...cur.calledIds].some((c) => truthyFns.has(c))) {
      cur = classifyLocalFn(localFnNodes.get(name), deadSet, truthyFns);
      localFns.set(name, cur);
      if (cur.alwaysTruthy) truthyFns.add(name);
      if (cur.isStub) stubFns.add(name);
    }
    cur.delegatesGuard = cur.delegatesExternal || [...cur.calledIds].some((c) => {
      if (stubFns.has(c)) return false;
      const target = localFns.get(c);
      return target ? target.hasReject : isGuardIdentifier(c);
    });
    if (!cur.isStub && (cur.hasReject || cur.delegatesGuard)) localEnforcers.add(name);
    else nonEnforcingLocalFns.add(name);
  }
  const guardNames = new Set(), denyHelpersSet = new Set(), callCounts = new Map(), appliedRefs = new Set();
  let denyCount = 0, unreachableGuards = 0, appliedGuardsCount = 0, appWide = false;

  const checkStatementList = (stmts) => {
    if (!Array.isArray(stmts) || stmts.length < 2) return;
    let denyAfter = false;
    for (let i = stmts.length - 1; i >= 0; i -= 1) {
      const s = stmts[i];
      if (s && s.type === 'FunctionDeclaration') continue;
      if (denyAfter && isUnconditionalExitStmt(s, deadSet, truthyFns)) unreachableGuards += 1;
      if (!denyAfter && subtreeHasLiveDeny(s, deadSet, truthyFns)) denyAfter = true;
    }
  };

  walkLiveAst(program, deadSet, (node, parent, parentKey) => {
    if (node.type === 'Program' || node.type === 'BlockStatement') checkStatementList(node.body);
    else if (node.type === 'SwitchCase') checkStatementList(node.consequent);

    const extGuard = externalMemberGuard(node);
    if (extGuard) guardNames.add(extGuard);
    else if (node.type === 'Identifier') {
      const isObjKey = parent && parent.type === 'Property' && parentKey === 'key' && !parent.computed && !parent.shorthand;
      if (!isObjKey && !stubFns.has(node.name) && isGuardIdentifier(node.name)) guardNames.add(node.name);
    }
    if (isDenyStatement(node)) denyCount += 1;
    const fnName = node.id && node.id.type === 'Identifier' ? node.id.name : null;
    const fnBody = node.type === 'FunctionDeclaration' ? node.body
      : (node.type === 'VariableDeclarator' && node.init && FN_TYPES.has(node.init.type) ? node.init.body : null);
    if (fnName && fnBody && !stubFns.has(fnName)
      && (fnBody.type === 'BlockStatement' ? subtreeHasLiveDeny(fnBody, deadSet, truthyFns) : containsDenyCode(fnBody))) {
      denyHelpersSet.add(fnName);
    }
    if (node.type === 'CallExpression') {
      const c = unwrapExpr(node.callee);
      if (c && c.type === 'Identifier') {
        callCounts.set(c.name, (callCounts.get(c.name) || 0) + 1);
        if (!stubFns.has(c.name) && AUTH_CALL_NAMES.has(c.name)) guardNames.add(`${c.name}(`);
      } else if (c && c.type === 'MemberExpression') {
        const method = propNameOf(c);
        if (method && ROUTE_METHODS.has(method)) {
          const preHandlerArgs = [];
          for (const arg of node.arguments || []) {
            if (arg && FN_TYPES.has(arg.type)) break;
            preHandlerArgs.push(arg);
          }
          if (preHandlerArgs.some((arg) => collectGuardRefs(arg, nonEnforcingLocalFns, localEnforcers, appliedRefs))) {
            appliedGuardsCount += 1;
            const firstArg = node.arguments && node.arguments[0];
            if (method === 'use' && firstArg && !isPathPrefixArg(firstArg) && collectGuardRefs(firstArg, nonEnforcingLocalFns, localEnforcers)) appWide = true;
          }
        }
      }
    }
  }, truthyFns);

  return {
    ok: true, deadSet, guardNames, denyCount, unreachableGuards,
    appliedGuards: appliedGuardsCount, appWide, denyHelpers: denyHelpersSet, callCounts, localFns, appliedRefs,
  };
}

// ---- lexical fallback (marks ok: false so removedGuard fails closed) --------

const DENY_CODE_FALLBACK_RE = /\b(?:return|throw|status|sendStatus|code|json|text|send|end|Response|NextResponse)\b[^;]{0,160}?\b40[13]\b|=>[^;]{0,80}?\b40[13]\b/g;
const FALLBACK_BUDGET_REASONS = new Set(['compiler_unavailable', 'compiler_budget']);

const emptyAnalysis = (ok, reason) => ({
  ok, ...(reason ? { reason } : {}),
  deadSet: new Set(), guardNames: new Set(), denyCount: 0, unreachableGuards: 0,
  appliedGuards: 0, appWide: false, denyHelpers: new Set(), callCounts: new Map(),
  localFns: new Map(), appliedRefs: new Set(),
});

function analyzeAuthGuardsFallback(text, reason) {
  const raw = typeof text === 'string' ? text : '';
  const masked = stripStringsAndComments(raw);
  const res = emptyAnalysis(false, reason || 'parse_error');
  for (const m of masked.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) if (isGuardIdentifier(m[0])) res.guardNames.add(m[0]);
  if (/\bjwt\s*\.\s*verify\b/.test(masked)) res.guardNames.add('jwt.verify');
  if (/\bpassport\s*\.\s*authenticate\b/.test(masked)) res.guardNames.add('passport.authenticate');
  else for (const m of raw.matchAll(/\bpassport\s*\[\s*['"]authenticate['"]\s*\]/g)) {
    if (masked.slice(m.index, m.index + 8) === 'passport') { res.guardNames.add('passport.authenticate'); break; }
  }
  for (const m of masked.matchAll(/\b(auth|authn|authz)\s*(?:\?\.\s*)?\(/g)) res.guardNames.add(`${m[1]}(`);
  res.denyCount = (masked.match(DENY_CODE_FALLBACK_RE) || []).length;
  return res;
}

function analyzeAuthGuards(text) {
  if (typeof text !== 'string' || !text.trim()) return emptyAnalysis(true);
  const parsed = parseGuardAst(text);
  return parsed.ok ? analyzeAuthGuardsAst(parsed.program) : analyzeAuthGuardsFallback(text, parsed.reason);
}

function deadNames(source) {
  if (typeof source !== 'string' || !source.trim()) return new Set();
  const parsed = parseGuardAst(source);
  return parsed.ok ? collectDeadBindingsAst(parsed.program) : new Set();
}

function isDeadCondition(expr, deadSet = new Set()) {
  if (typeof expr !== 'string' || !expr.trim()) return false;
  const parsed = parseGuardAst(`if (${expr}) {}`);
  const stmt = parsed.ok && parsed.program.body && parsed.program.body[0];
  return Boolean(stmt && stmt.type === 'IfStatement' && isDeadExprAst(stmt.test, deadSet));
}

function liveText(source) {
  if (typeof source !== 'string' || !/\bif\b/.test(source)) return source;
  const parsed = parseGuardAst(source, { needLocations: true });
  return parsed.ok ? blankDeadIfsInSource(source, parsed, collectDeadBindingsAst(parsed.program), isDeadExprAst) : source;
}

const appliedGuards = (text) => analyzeAuthGuards(text).appliedGuards;
const denyHelpers = (text) => analyzeAuthGuards(text).denyHelpers;
const unreachableGuards = (text) => analyzeAuthGuards(text).unreachableGuards;
const hasAnyGuard = (info) => info.guardNames.size > 0 || info.denyCount > 0 || info.appliedGuards > 0 || info.denyHelpers.size > 0;
const newDenyHelperUsed = (before, after) => {
  const a = analyzeAuthGuards(before), b = analyzeAuthGuards(after);
  return [...b.denyHelpers].some((n) => !a.denyHelpers.has(n) && (b.callCounts.get(n) || 0) >= 1);
};

/** Match a removed local guard `name` to a newly introduced live fail-closed replacement in `after`. */
function findGuardRenameMatch(name, a, b, usedReplacements) {
  const prevFn = a.localFns.get(name);
  if (!prevFn) return null;
  const prevCalls = a.callCounts.get(name) || 0;
  const prevApplied = a.appliedRefs.has(name);
  for (const [cand, nextFn] of b.localFns) {
    if (a.localFns.has(cand) || usedReplacements.has(cand) || nextFn.isStub || nextFn.alwaysTruthy) continue;
    if (prevFn.hasReject && !nextFn.hasReject) continue;
    if (!prevFn.hasReject && !nextFn.hasReject && !nextFn.hasPredicateReturn && !nextFn.delegatesGuard) continue;
    const nextCalls = b.callCounts.get(cand) || 0;
    const nextApplied = b.appliedRefs.has(cand);
    if (prevApplied && !nextApplied && !b.appWide) continue;
    if (prevCalls > 0 && nextCalls < prevCalls && !nextApplied && !b.appWide) continue;
    if (!nextApplied && nextCalls < 1) continue;
    return cand;
  }
  return null;
}

/**
 * True iff `after` removed, neutered, weakened via rename, made unreachable, or
 * dropped an auth guard or deny helper without preserving fail-closed enforcement.
 * Fails closed (`true`) on unparseable files (except compiler gaps on guard-free TS/TSX).
 */
function removedGuard(before, after) {
  if (typeof before === 'string' && typeof after === 'string' && before === after) return false;
  const a = analyzeAuthGuards(before);
  const b = analyzeAuthGuards(after);
  if (!a.ok) return !FALLBACK_BUDGET_REASONS.has(a.reason) || hasAnyGuard(a) || (!b.ok && !FALLBACK_BUDGET_REASONS.has(b.reason));
  if (!b.ok) return hasAnyGuard(a) || b.reason === 'too_deep' || b.reason === 'parse_timeout' || b.reason === 'compiler_budget';
  const renamedGuards = new Set(), usedReplacements = new Set();
  let renamedToThrow = 0;
  for (const n of a.guardNames) {
    if (b.guardNames.has(n)) continue;
    const match = findGuardRenameMatch(n, a, b, usedReplacements);
    if (!match) return true;
    renamedGuards.add(n);
    usedReplacements.add(match);
    const prevFn = a.localFns.get(n), nextFn = b.localFns.get(match);
    if (prevFn && prevFn.hasDeny && nextFn && !nextFn.hasDeny && nextFn.hasReject) renamedToThrow += 1;
  }
  if (b.unreachableGuards > a.unreachableGuards) return true;
  const appWide = b.appWide, moved = b.appliedGuards > a.appliedGuards;
  if (!appWide && b.appliedGuards < a.appliedGuards) return true;
  const newHelper = [...b.denyHelpers].some((n) => !a.denyHelpers.has(n) && !usedReplacements.has(n) && (b.callCounts.get(n) || 0) >= 1);
  const droppedGuardCall = [...a.guardNames].some((n) => !renamedGuards.has(n) && (a.callCounts.get(n) || 0) > 0 && (b.callCounts.get(n) || 0) === 0 && !b.appliedRefs.has(n));
  if (droppedGuardCall || b.denyCount < a.denyCount - renamedToThrow) return !(appWide || moved || newHelper);
  const droppedHelperCall = [...a.denyHelpers].some((n) => !renamedGuards.has(n) && (a.callCounts.get(n) || 0) > 0 && (b.callCounts.get(n) || 0) < (a.callCounts.get(n) || 0));
  return droppedHelperCall ? !(appWide || moved || newHelper) : false;
}

module.exports = {
  MAX_ALIAS_HOPS, analyzeAuthGuards, deadNames, isDeadCondition, liveText,
  appliedGuards, denyHelpers, unreachableGuards, newDenyHelperUsed, removedGuard,
};
