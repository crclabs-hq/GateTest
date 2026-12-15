'use strict';

/**
 * Canonical engine rules for JS/TS auth guard removal & replacement
 * (KI #238 items 2 & 6): applied middleware, deny helpers, unreachable guards,
 * dead-branch/always-truthy-stub folding, and renamed/neutered guard detection.
 *
 * Uses the bounded ESTree parser (`auth-guard-parse.js`), iterative AST walker
 * (`ast-walk.js`), and canonical auth vocabulary (`auth-signal-vocabulary.js`).
 * Imported and re-exported by `src/modules/auth-bypass.js` and imported by the
 * paid-fix security-regression screen (`website/app/lib/fix-security-regression.js`).
 */

const { walkAst, FN_TYPES } = require('./ast-walk');
const { parseGuardAst, blankDeadIfsInSource } = require('./auth-guard-parse');
const { stripStringsAndComments } = require('./source-strip');
const {
  MAX_ALIAS_HOPS, TREE_WALK_OPTS, ROUTE_METHODS, AUTH_CALL_NAMES,
  unwrapExpr, propNameOf, isGuardIdentifier, externalMemberGuard, isPathPrefixArg,
  isDeadExprAst, collectProgramBindings, walkLiveAst,
  containsDenyCode, isDenyStatement, subtreeHasLiveDeny, isUnconditionalExitStmt, classifyLocalFn,
} = require('./auth-guard-ast');

const collectDeadBindingsAst = (program) => collectProgramBindings(program).dead;

function collectGuardRefs(node, excludedFns, localEnforcers, outMap, outSet) {
  if (!node) return false;
  let found = false;
  const seenInArg = new Set();
  const addRef = (name) => {
    found = true;
    if (seenInArg.has(name)) return;
    seenInArg.add(name);
    if (outMap) outMap.set(name, (outMap.get(name) || 0) + 1);
    if (outSet) outSet.add(name);
  };
  walkAst(node, (cur) => {
    if (cur.type === 'Identifier') {
      if (excludedFns && excludedFns.has(cur.name)) return true;
      if ((localEnforcers && localEnforcers.has(cur.name)) || isGuardIdentifier(cur.name)) addRef(cur.name);
    } else if (externalMemberGuard(cur) === 'passport.authenticate') {
      addRef('passport.authenticate');
    } else if (cur.type === 'CallExpression' && cur.callee && cur.callee.type === 'Identifier' && AUTH_CALL_NAMES.has(cur.callee.name)) {
      addRef(`${cur.callee.name}(`);
    }
    return true;
  }, TREE_WALK_OPTS);
  return found;
}

/** Single-pass AST analysis of auth guards, deny sites, unreachable guards, applied middleware, and deny helpers. */
function analyzeAuthGuardsAst(program) {
  const { dead: deadSet, truthy: truthySet, nonRejectVars, localFnNodes, mutatedFns } = collectProgramBindings(program);
  const localFns = new Map(), truthyFns = new Set(), stubFns = new Set();
  for (const [name, fn] of localFnNodes) {
    const info = classifyLocalFn(fn, deadSet, truthySet, truthyFns, nonRejectVars);
    localFns.set(name, info);
    if (info.alwaysTruthy) truthyFns.add(name);
    if (info.isStub) stubFns.add(name);
  }
  for (let hop = 0; hop < MAX_ALIAS_HOPS && truthyFns.size > 0; hop += 1) {
    let changed = false;
    for (const [name, info] of localFns) {
      if (info.alwaysTruthy || info.calledIds.size === 0 || ![...info.calledIds].some((c) => truthyFns.has(c))) continue;
      const next = classifyLocalFn(localFnNodes.get(name), deadSet, truthySet, truthyFns, nonRejectVars);
      localFns.set(name, next);
      if (next.alwaysTruthy) { truthyFns.add(name); changed = true; }
      if (next.isStub) stubFns.add(name);
    }
    if (!changed) break;
  }
  const localEnforcers = new Set(), nonEnforcingLocalFns = new Set();
  for (const [name, info] of localFns) {
    info.delegatesGuard = info.delegatesExternal || [...info.calledIds].some((c) => {
      if (stubFns.has(c)) return false;
      const target = localFns.get(c);
      return target ? target.hasReject : isGuardIdentifier(c);
    });
    if (!info.isStub && (info.hasReject || info.delegatesGuard)) localEnforcers.add(name);
    else nonEnforcingLocalFns.add(name);
  }
  for (const [name, fns] of mutatedFns) {
    const infos = fns.map((fn) => classifyLocalFn(fn, deadSet, truthySet, truthyFns, nonRejectVars));
    nonEnforcingLocalFns.add(name);
    if (infos.some((i) => i.isStub || !i.hasReject)) stubFns.add(name);
    if (infos.length > 0 && infos.every((i) => i.alwaysTruthy)) truthyFns.add(name);
  }

  const guardNames = new Set();
  const denyHelpersSet = new Set();
  const callCounts = new Map();
  const appliedRefCounts = new Map();
  const appWideRefs = new Set();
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
      if (denyAfter && isUnconditionalExitStmt(s, deadSet, truthySet, truthyFns, nonRejectVars)) unreachableGuards += 1;
      if (!denyAfter && subtreeHasLiveDeny(s, deadSet, truthySet, truthyFns)) denyAfter = true;
    }
  };

  walkLiveAst(program, deadSet, (node, parent, parentKey) => {
    if (node.type === 'Program' || node.type === 'BlockStatement') checkStatementList(node.body);
    else if (node.type === 'SwitchCase') checkStatementList(node.consequent);

    const extGuard = externalMemberGuard(node);
    if (extGuard) {
      guardNames.add(extGuard);
    } else if (node.type === 'Identifier') {
      const isObjKey = parent && parent.type === 'Property' && parentKey === 'key' && !parent.computed && !parent.shorthand;
      if (!isObjKey && !stubFns.has(node.name) && isGuardIdentifier(node.name)) guardNames.add(node.name);
    }

    if (isDenyStatement(node, deadSet, truthySet, truthyFns)) denyCount += 1;

    if (node.type === 'FunctionDeclaration' && node.id && node.id.type === 'Identifier') {
      if (!stubFns.has(node.id.name) && subtreeHasLiveDeny(node.body, deadSet, truthySet, truthyFns)) denyHelpersSet.add(node.id.name);
    } else if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier' && node.init && FN_TYPES.has(node.init.type)) {
      const body = node.init.body;
      if (!stubFns.has(node.id.name) && body && (body.type === 'BlockStatement' ? subtreeHasLiveDeny(body, deadSet, truthySet, truthyFns) : containsDenyCode(body, deadSet, truthySet, truthyFns))) {
        denyHelpersSet.add(node.id.name);
      }
    }

    if (node.type === 'CallExpression') {
      const callee = unwrapExpr(node.callee);
      if (callee && callee.type === 'Identifier') {
        callCounts.set(callee.name, (callCounts.get(callee.name) || 0) + 1);
        if (!stubFns.has(callee.name) && AUTH_CALL_NAMES.has(callee.name)) guardNames.add(`${callee.name}(`);
      } else if (callee && callee.type === 'MemberExpression') {
        const method = propNameOf(callee);
        if (method && ROUTE_METHODS.has(method)) {
          const preHandlerArgs = [];
          for (const arg of node.arguments || []) {
            if (arg && FN_TYPES.has(arg.type)) break;
            preHandlerArgs.push(arg);
          }
          const routeRefs = new Set();
          let matched = false;
          for (const arg of preHandlerArgs) {
            if (collectGuardRefs(arg, nonEnforcingLocalFns, localEnforcers, null, routeRefs)) matched = true;
          }
          if (matched) {
            appliedGuardsCount += 1;
            for (const r of routeRefs) appliedRefCounts.set(r, (appliedRefCounts.get(r) || 0) + 1);
            const firstArg = node.arguments && node.arguments[0];
            if (method === 'use' && firstArg && !isPathPrefixArg(firstArg) && collectGuardRefs(firstArg, nonEnforcingLocalFns, localEnforcers, null, appWideRefs)) {
              appWide = true;
            }
          }
        }
      }
    }
  }, truthySet, truthyFns);

  return {
    ok: true, deadSet, guardNames, denyCount, unreachableGuards, appliedGuards: appliedGuardsCount, appWide,
    denyHelpers: denyHelpersSet, callCounts, localFns, appliedRefs: new Set(appliedRefCounts.keys()), appliedRefCounts, appWideRefs,
  };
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
    localFns: new Map(), appliedRefs: new Set(), appliedRefCounts: new Map(), appWideRefs: new Set(),
  };
}

function analyzeAuthGuards(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return {
      ok: true, deadSet: new Set(), guardNames: new Set(), denyCount: 0,
      unreachableGuards: 0, appliedGuards: 0, appWide: false, denyHelpers: new Set(), callCounts: new Map(),
      localFns: new Map(), appliedRefs: new Set(), appliedRefCounts: new Map(), appWideRefs: new Set(),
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

/** Match a removed local guard `name` to a newly introduced live fail-closed auth replacement in `after`. */
function findGuardRenameMatch(name, a, b, usedReplacements) {
  const prevFn = a.localFns.get(name);
  if (!prevFn) return null;
  const prevCalls = a.callCounts.get(name) || 0;
  const prevApplied = a.appliedRefCounts.get(name) || 0;
  for (const [cand, nextFn] of b.localFns) {
    if (a.localFns.has(cand) || usedReplacements.has(cand) || nextFn.isStub || nextFn.alwaysTruthy) continue;
    if (!(nextFn.hasDeny || nextFn.delegatesGuard || nextFn.hasAuthRead)) continue;
    if (prevFn.hasReject && !nextFn.hasReject) continue;
    if (!prevFn.hasReject && !nextFn.hasReject && !nextFn.hasPredicateReturn && !nextFn.delegatesGuard) continue;
    const nextCalls = b.callCounts.get(cand) || 0;
    const nextApplied = b.appliedRefCounts.get(cand) || 0;
    const coversAppWide = b.appWideRefs.has(cand);
    if (prevApplied > 0 && nextApplied < prevApplied && !coversAppWide) continue;
    if (prevCalls > 0 && nextCalls < prevCalls && nextApplied === 0 && !coversAppWide) continue;
    if (nextApplied === 0 && nextCalls < 1) continue;
    return cand;
  }
  return null;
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
  const appWide = b.appWide;
  const moved = b.appliedGuards > a.appliedGuards;
  if (!appWide && b.appliedGuards < a.appliedGuards) return true;
  const newHelper = [...b.denyHelpers].some((n) => !a.denyHelpers.has(n) && !usedReplacements.has(n) && (b.callCounts.get(n) || 0) >= 1);
  for (const [n, prevApplied] of a.appliedRefCounts) {
    if (renamedGuards.has(n) || b.appWideRefs.has(n)) continue;
    if ((b.appliedRefCounts.get(n) || 0) < prevApplied) return true;
  }
  const droppedGuardCall = [...a.guardNames].some((n) => {
    if (renamedGuards.has(n) || b.appWideRefs.has(n)) return false;
    const prev = a.callCounts.get(n) || 0;
    return prev > 0 && (b.callCounts.get(n) || 0) < prev && (b.appliedRefCounts.get(n) || 0) <= (a.appliedRefCounts.get(n) || 0);
  });
  if (droppedGuardCall || b.denyCount < a.denyCount - renamedToThrow) return !(appWide || moved || newHelper);
  const droppedHelperCall = [...a.denyHelpers].some((n) => {
    if (renamedGuards.has(n)) return false;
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
