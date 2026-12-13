'use strict';

/**
 * Canonical engine rules for JS/TS auth guard removal & replacement
 * (KI #238 item 6): applied middleware, deny helpers, unreachable guards,
 * and dead-condition auth-guard folding (single-line, multi-line, nested,
 * and bounded multi-hop constant-false aliases).
 *
 * Uses the bounded ESTree parser (`auth-guard-parse.js`), iterative AST walker
 * (`ast-walk.js`), and canonical auth vocabulary (`auth-signal-vocabulary.js`).
 * Imported and re-exported by `src/modules/auth-bypass.js` and imported by the
 * paid-fix security-regression screen (`website/app/lib/fix-security-regression.js`).
 */

const { walkAst, FN_TYPES } = require('./ast-walk');
const { parseGuardAst, blankDeadIfsInSource } = require('./auth-guard-parse');
const { stripStringsAndComments } = require('./source-strip');
const { AUTH_MIDDLEWARE, AUTH_HEURISTIC_RE } = require('./auth-signal-vocabulary');

const MAX_ALIAS_HOPS = 8;
const TREE_WALK_OPTS = { dedupe: false };
const AUTH_MIDDLEWARE_SET = new Set(AUTH_MIDDLEWARE);
const ROUTE_METHODS = new Set(['use', 'get', 'post', 'put', 'patch', 'delete', 'all', 'route']);
const DENY_STATUS_CODES = new Set([401, 403]);
const DENY_CALLEE_NAMES = new Set(['status', 'sendStatus', 'code', 'json', 'text', 'send', 'end', 'throw', 'Response', 'NextResponse']);
const AUTH_CALL_NAMES = new Set(['auth', 'authn', 'authz']);
const SESSION_AUTH_IDENTIFIERS = new Set([
  'getSession', 'getServerSession', 'currentUser', 'getAuth', 'useAuth', 'verifyJwt',
  'requireSession', 'checkPwCookie', 'verifySignature', 'verifyHmac', 'authenticateApiKey',
  'getAdminUser', 'createServerComponentClient', 'createRouteHandlerClient',
]);

const unwrapExpr = (n) => (n && (n.type === 'ChainExpression' || n.type === 'AwaitExpression')
  ? unwrapExpr(n.expression || n.argument)
  : n);

const propNameOf = (member) => {
  if (!member || member.type !== 'MemberExpression') return null;
  if (!member.computed) return member.property && member.property.type === 'Identifier' ? member.property.name : null;
  return member.property && member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
};

function isGuardIdentifier(name) {
  return Boolean(name && (AUTH_MIDDLEWARE_SET.has(name) || AUTH_HEURISTIC_RE.test(name) || SESSION_AUTH_IDENTIFIERS.has(name)));
}

function isPathPrefixArg(node) {
  const e = unwrapExpr(node);
  if (!e) return false;
  if (e.type === 'Literal') return typeof e.value === 'string' || Boolean(e.regex);
  return e.type === 'TemplateLiteral' || e.type === 'ArrayExpression';
}

function isAlwaysTruthyLiteral(node, deadSet, depth = 0) {
  const e = unwrapExpr(node);
  if (!e || depth > MAX_ALIAS_HOPS) return false;
  if (e.type === 'Literal') return Boolean(e.value);
  if (e.type === 'UnaryExpression' && e.operator === '!') return isDeadExprAst(e.argument, deadSet, depth + 1);
  return false;
}

/** True iff an ESTree expression is statically dead (always falsy). */
function isDeadExprAst(node, deadSet, depth = 0) {
  const e = unwrapExpr(node);
  if (!e || depth > MAX_ALIAS_HOPS) return false;
  if (e.type === 'Literal') return e.value === false || e.value === 0 || e.value === null;
  if (e.type === 'Identifier') return e.name === 'undefined' || Boolean(deadSet && deadSet.has(e.name));
  if (e.type === 'UnaryExpression') {
    if (e.operator === 'void') return true;
    if (e.operator === '!') return isAlwaysTruthyLiteral(e.argument, deadSet, depth + 1);
    return false;
  }
  if (e.type === 'CallExpression' && e.callee && e.callee.type === 'Identifier' && e.callee.name === 'Boolean') {
    return e.arguments.length === 0 || isDeadExprAst(e.arguments[0], deadSet, depth + 1);
  }
  if (e.type === 'LogicalExpression') {
    if (e.operator === '&&') return isDeadExprAst(e.left, deadSet, depth + 1) || isDeadExprAst(e.right, deadSet, depth + 1);
    if (e.operator === '||') return isDeadExprAst(e.left, deadSet, depth + 1) && isDeadExprAst(e.right, deadSet, depth + 1);
    return false;
  }
  return false;
}

/**
 * Collect names bound once to a statically falsy value (or bounded alias chain
 * of up to 8 hops) and never reassigned or updated. Strictly O(N).
 */
function collectDeadBindingsAst(program) {
  const declCounts = new Map();
  const mutated = new Set();
  const declarators = [];

  walkAst(program, (node) => {
    if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations || []) {
        if (d && d.id && d.id.type === 'Identifier') {
          const name = d.id.name;
          declCounts.set(name, (declCounts.get(name) || 0) + 1);
          declarators.push({ name, kind: node.kind, init: d.init });
        }
      }
    } else if (node.type === 'AssignmentExpression' && node.left && node.left.type === 'Identifier') {
      mutated.add(node.left.name);
    } else if (node.type === 'UpdateExpression' && node.argument && node.argument.type === 'Identifier') {
      mutated.add(node.argument.name);
    } else if ((node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left && node.left.type === 'Identifier') {
      mutated.add(node.left.name);
    }
  }, TREE_WALK_OPTS);

  const dead = new Set();
  const edges = [];
  for (const { name, kind, init } of declarators) {
    if (!init) continue;
    const singleBinding = kind === 'const' || ((declCounts.get(name) || 0) <= 1 && !mutated.has(name));
    if (!singleBinding) continue;
    if (isDeadExprAst(init, dead)) dead.add(name);
    else if (init.type === 'Identifier') edges.push([name, init.name]);
  }
  for (let hop = 0; hop < MAX_ALIAS_HOPS && edges.length > 0; hop += 1) {
    let changed = false;
    for (const [lhs, rhs] of edges) {
      if (!dead.has(lhs) && dead.has(rhs)) { dead.add(lhs); changed = true; }
    }
    if (!changed) break;
  }
  return dead;
}

/** Walk ESTree skipping the consequent of any `IfStatement` whose test is statically dead. */
function walkLiveAst(root, deadSet, visitor) {
  walkAst(root, (node, parent, parentKey) => {
    if (node.type === 'IfStatement' && isDeadExprAst(node.test, deadSet)) {
      if (node.alternate) walkLiveAst(node.alternate, deadSet, visitor);
      return false;
    }
    return visitor(node, parent, parentKey);
  }, TREE_WALK_OPTS);
}

function containsDenyCode(node) {
  if (!node) return false;
  let found = false;
  walkAst(node, (cur) => {
    if (found) return false;
    if (cur !== node && FN_TYPES.has(cur.type)) return false;
    if (cur.type === 'Literal' && DENY_STATUS_CODES.has(cur.value)) { found = true; return false; }
    return true;
  }, TREE_WALK_OPTS);
  return found;
}

function exprHasDenyCall(node) {
  if (!node) return false;
  let found = false;
  walkAst(node, (cur) => {
    if (found) return false;
    if (cur !== node && FN_TYPES.has(cur.type)) return false;
    if (cur.type === 'CallExpression' || cur.type === 'NewExpression') {
      const callee = unwrapExpr(cur.callee);
      const name = callee && callee.type === 'Identifier' ? callee.name : propNameOf(callee);
      if (name && DENY_CALLEE_NAMES.has(name) && cur.arguments.some(containsDenyCode)) {
        found = true;
        return false;
      }
    }
    return true;
  }, TREE_WALK_OPTS);
  return found;
}

function isDenyStatement(stmt) {
  if (!stmt) return false;
  if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement') {
    return containsDenyCode(stmt.argument);
  }
  if (stmt.type === 'ExpressionStatement') {
    return exprHasDenyCall(stmt.expression);
  }
  if (stmt.type === 'VariableDeclaration') {
    return (stmt.declarations || []).some((d) => d && d.init && exprHasDenyCall(d.init));
  }
  return false;
}

function subtreeHasLiveDeny(node, deadSet) {
  if (!node) return false;
  let found = false;
  walkLiveAst(node, deadSet, (cur) => {
    if (found) return false;
    if (cur !== node && FN_TYPES.has(cur.type)) return false;
    if (isDenyStatement(cur)) { found = true; return false; }
    return true;
  });
  return found;
}

function isUnconditionalExitStmt(stmt) {
  if (!stmt) return false;
  if (stmt.type === 'ReturnStatement') return !containsDenyCode(stmt.argument);
  if (stmt.type === 'ExpressionStatement') {
    const e = unwrapExpr(stmt.expression);
    return Boolean(e && e.type === 'CallExpression' && e.callee && e.callee.type === 'Identifier' && e.callee.name === 'next' && e.arguments.length === 0);
  }
  return false;
}

function subtreeHasGuardName(node) {
  if (!node) return false;
  let found = false;
  walkAst(node, (cur) => {
    if (found) return false;
    if (cur.type === 'Identifier' && isGuardIdentifier(cur.name)) { found = true; return false; }
    if (cur.type === 'MemberExpression' && cur.object && cur.object.type === 'Identifier'
      && cur.object.name === 'passport' && propNameOf(cur) === 'authenticate') {
      found = true;
      return false;
    }
    if (cur.type === 'CallExpression' && cur.callee && cur.callee.type === 'Identifier' && AUTH_CALL_NAMES.has(cur.callee.name)) {
      found = true;
      return false;
    }
    return true;
  }, TREE_WALK_OPTS);
  return found;
}

/** Single-pass AST analysis of auth guards, deny sites, unreachable guards, applied middleware, and deny helpers. */
function analyzeAuthGuardsAst(program) {
  const deadSet = collectDeadBindingsAst(program);
  const guardNames = new Set();
  const denyHelpersSet = new Set();
  const callCounts = new Map();
  let denyCount = 0;
  let unreachableGuards = 0;
  let appliedGuardsCount = 0;
  let appWide = false;

  const checkStatementList = (stmts) => {
    if (!Array.isArray(stmts) || stmts.length < 2) return;
    let denyAfter = false;
    for (let i = stmts.length - 1; i >= 0; i -= 1) {
      const s = stmts[i];
      // FunctionDeclarations are hoisted in JS: a helper declared below a return is still reachable.
      if (s && s.type === 'FunctionDeclaration') continue;
      if (denyAfter && isUnconditionalExitStmt(s)) unreachableGuards += 1;
      if (!denyAfter && subtreeHasLiveDeny(s, deadSet)) denyAfter = true;
    }
  };

  walkLiveAst(program, deadSet, (node, parent, parentKey) => {
    if (node.type === 'Program' || node.type === 'BlockStatement') checkStatementList(node.body);
    else if (node.type === 'SwitchCase') checkStatementList(node.consequent);

    if (node.type === 'Identifier') {
      const isObjKey = parent && parent.type === 'Property' && parentKey === 'key' && !parent.computed && !parent.shorthand;
      if (!isObjKey && isGuardIdentifier(node.name)) guardNames.add(node.name);
    } else if (node.type === 'MemberExpression' && node.object && node.object.type === 'Identifier'
      && node.object.name === 'passport' && propNameOf(node) === 'authenticate') {
      guardNames.add('passport.authenticate');
    } else if (node.type === 'MemberExpression' && node.object && node.object.type === 'Identifier'
      && node.object.name === 'jwt' && propNameOf(node) === 'verify') {
      guardNames.add('jwt.verify');
    }

    if (isDenyStatement(node)) denyCount += 1;

    if (node.type === 'FunctionDeclaration' && node.id && node.id.type === 'Identifier') {
      if (subtreeHasLiveDeny(node.body, deadSet)) denyHelpersSet.add(node.id.name);
    } else if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier' && node.init && FN_TYPES.has(node.init.type)) {
      const body = node.init.body;
      if (body && (body.type === 'BlockStatement' ? subtreeHasLiveDeny(body, deadSet) : containsDenyCode(body))) {
        denyHelpersSet.add(node.id.name);
      }
    }

    if (node.type === 'CallExpression') {
      const callee = unwrapExpr(node.callee);
      if (callee && callee.type === 'Identifier') {
        callCounts.set(callee.name, (callCounts.get(callee.name) || 0) + 1);
        if (AUTH_CALL_NAMES.has(callee.name)) guardNames.add(`${callee.name}(`);
      } else if (callee && callee.type === 'MemberExpression') {
        const method = propNameOf(callee);
        if (method && ROUTE_METHODS.has(method)) {
          const preHandlerArgs = [];
          for (const arg of node.arguments || []) {
            if (arg && FN_TYPES.has(arg.type)) break;
            preHandlerArgs.push(arg);
          }
          if (preHandlerArgs.some(subtreeHasGuardName)) {
            appliedGuardsCount += 1;
            const firstArg = node.arguments && node.arguments[0];
            if (method === 'use' && firstArg && !isPathPrefixArg(firstArg) && subtreeHasGuardName(firstArg)) {
              appWide = true;
            }
          }
        }
      }
    }
  });

  return { ok: true, deadSet, guardNames, denyCount, unreachableGuards, appliedGuards: appliedGuardsCount, appWide, denyHelpers: denyHelpersSet, callCounts };
}

// ---- lexical fallback (marks ok: false so removedGuard fails closed) --------

const DENY_CODE_FALLBACK_RE = /\b(?:return|throw|status|sendStatus|code|json|text|send|end|Response|NextResponse)\b[^;]{0,160}?\b40[13]\b|=>[^;]{0,80}?\b40[13]\b/g;
const FALLBACK_BUDGET_REASONS = new Set(['compiler_unavailable', 'compiler_budget']);

function analyzeAuthGuardsFallback(text, reason) {
  const raw = typeof text === 'string' ? text : '';
  const masked = stripStringsAndComments(raw);
  const guardNames = new Set();
  for (const m of masked.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) {
    if (isGuardIdentifier(m[0])) guardNames.add(m[0]);
  }
  if (/\bjwt\s*\.\s*verify\b/.test(masked)) guardNames.add('jwt.verify');
  if (/\bpassport\s*\.\s*authenticate\b/.test(masked)) {
    guardNames.add('passport.authenticate');
  } else {
    for (const m of raw.matchAll(/\bpassport\s*\[\s*['"]authenticate['"]\s*\]/g)) {
      if (masked.slice(m.index, m.index + 8) === 'passport') { guardNames.add('passport.authenticate'); break; }
    }
  }
  for (const m of masked.matchAll(/\b(auth|authn|authz)\s*(?:\?\.\s*)?\(/g)) guardNames.add(`${m[1]}(`);
  const denyCount = (masked.match(DENY_CODE_FALLBACK_RE) || []).length;
  return {
    ok: false, reason: reason || 'parse_error',
    deadSet: new Set(), guardNames, denyCount, unreachableGuards: 0,
    appliedGuards: 0, appWide: false, denyHelpers: new Set(), callCounts: new Map(),
  };
}

function analyzeAuthGuards(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return {
      ok: true, deadSet: new Set(), guardNames: new Set(), denyCount: 0,
      unreachableGuards: 0, appliedGuards: 0, appWide: false, denyHelpers: new Set(), callCounts: new Map(),
    };
  }
  const parsed = parseGuardAst(text);
  return parsed.ok ? analyzeAuthGuardsAst(parsed.program) : analyzeAuthGuardsFallback(text, parsed.reason);
}

/** Names bound once to a statically falsy literal (or bounded alias chain) in JS/TS source. */
function deadNames(source) {
  if (typeof source !== 'string' || !source.trim()) return new Set();
  const parsed = parseGuardAst(source);
  return parsed.ok ? collectDeadBindingsAst(parsed.program) : new Set();
}

/** True iff a JS/TS condition expression is statically dead (always falsy). */
function isDeadCondition(expr, deadSet = new Set()) {
  if (typeof expr !== 'string' || !expr.trim()) return false;
  const parsed = parseGuardAst(`if (${expr}) {}`);
  if (!parsed.ok) return false;
  const stmt = parsed.program.body && parsed.program.body[0];
  return Boolean(stmt && stmt.type === 'IfStatement' && isDeadExprAst(stmt.test, deadSet));
}

/** Blank every dead `if (...) <consequent>` in JS/TS source, preserving newlines and offsets. */
function liveText(source) {
  if (typeof source !== 'string' || !/\bif\b/.test(source)) return source;
  const parsed = parseGuardAst(source, { needLocations: true });
  if (!parsed.ok) return source;
  return blankDeadIfsInSource(source, parsed, collectDeadBindingsAst(parsed.program), isDeadExprAst);
}

/** Count of route registrations that apply a recognised auth middleware before the handler. */
function appliedGuards(text) { return analyzeAuthGuards(text).appliedGuards; }

/** Local functions whose body denies with 401/403. */
function denyHelpers(text) { return analyzeAuthGuards(text).denyHelpers; }

/** Count of 401/403 denies made unreachable by an unconditional prior return or `next()`. */
function unreachableGuards(text) { return analyzeAuthGuards(text).unreachableGuards; }

/** True iff `after` introduced a new local deny helper and calls it in live code. */
function newDenyHelperUsed(before, after) {
  const a = analyzeAuthGuards(before);
  const b = analyzeAuthGuards(after);
  return [...b.denyHelpers].some((n) => !a.denyHelpers.has(n) && (b.callCounts.get(n) || 0) >= 1);
}

function hasAnyGuard(info) {
  return info.guardNames.size > 0 || info.denyCount > 0 || info.appliedGuards > 0 || info.denyHelpers.size > 0;
}

/**
 * True iff `after` removed, neutered, made unreachable, or dropped an auth guard
 * or deny helper that `before` enforced without replacing it via app-wide middleware,
 * route middleware, or a newly introduced live deny helper. Fails closed (`true`)
 * whenever `before` fails to parse (except `compiler_unavailable` / `compiler_budget`
 * on a guard-free TSX/TS file), whenever `before` had any guard and `after` cannot
 * be AST-parsed, or whenever `after` exceeds depth/timeout limits.
 */
function removedGuard(before, after) {
  if (typeof before === 'string' && typeof after === 'string' && before === after) return false;
  const a = analyzeAuthGuards(before);
  const b = analyzeAuthGuards(after);
  if (!a.ok) {
    if (!FALLBACK_BUDGET_REASONS.has(a.reason)) return true;
    if (hasAnyGuard(a)) return true;
    if (!b.ok && !FALLBACK_BUDGET_REASONS.has(b.reason)) return true;
    return false;
  }
  if (!b.ok) {
    if (hasAnyGuard(a)) return true;
    if (b.reason === 'too_deep' || b.reason === 'parse_timeout' || b.reason === 'compiler_budget') return true;
    return false;
  }
  if ([...a.guardNames].some((n) => !b.guardNames.has(n))) return true;
  if (b.unreachableGuards > a.unreachableGuards) return true;
  const appWide = b.appWide;
  const moved = b.appliedGuards > a.appliedGuards;
  if (!appWide && b.appliedGuards < a.appliedGuards) return true;
  const newHelper = [...b.denyHelpers].some((n) => !a.denyHelpers.has(n) && (b.callCounts.get(n) || 0) >= 1);
  if (b.denyCount < a.denyCount) return !(appWide || moved || newHelper);
  const droppedHelperCall = [...a.denyHelpers].some((n) => {
    const prev = a.callCounts.get(n) || 0;
    return prev > 0 && (b.callCounts.get(n) || 0) < prev;
  });
  if (droppedHelperCall) return !(appWide || moved || newHelper);
  return false;
}

module.exports = {
  MAX_ALIAS_HOPS,
  analyzeAuthGuards,
  deadNames,
  isDeadCondition,
  liveText,
  appliedGuards,
  denyHelpers,
  unreachableGuards,
  newDenyHelperUsed,
  removedGuard,
};
