'use strict';

/**
 * Loop and `switch` handling for the AST SSRF prover (`ast-ssrf.js`).
 *
 * Taint state is a map of tainted names, so the join of two states is the union
 * of their keys. A loop body may run zero or many times: it is walked on a copy
 * of the incoming state, re-walked with whatever it added (taint assigned in
 * iteration 1 is live in iteration 2) until the state stops growing, then joined
 * back. The state only grows, and only by keys the loop assigns, so it settles
 * within (assigned keys + 1) passes. A loop that would need more than HARD_CAP
 * passes is answered conservatively: every key it assigns is tainted and the
 * body is walked once more, never a silent pass.
 *
 * Everything here only ever ADDS taint to the caller's state (a validation, a
 * reassignment or a shadowing binding inside the statement acts on the copy), so
 * the code after a loop or `switch` sees at least what it saw when these
 * statements were not walked at all.
 *
 * Work is bounded for the WHOLE analysis by `createWork` (nested fixpoints
 * multiply, so a per-loop cap does not bound anything). The helper summaries and
 * the finding phase each get half of `limit`. Past its half, every remaining loop
 * in that phase gets one pass and no fixpoint; past twice its half, remaining
 * loops and switches are not entered. Each statement cut short is recorded and
 * reported as not checked; what was already proven stands.
 */

const HARD_CAP = 256;
const WORK_LIMIT = 4000000;
const CONTROL_FLOW_TYPES = new Set([
  'ForStatement', 'ForOfStatement', 'ForInStatement', 'WhileStatement',
  'DoWhileStatement', 'SwitchStatement', 'LabeledStatement',
]);
const JUMPS = new Set(['BreakStatement', 'ContinueStatement', 'ReturnStatement', 'ThrowStatement']);

/** Deterministic step counter for one analysis: one step per node visited or state entry copied. */
function createWork(limit = WORK_LIMIT) {
  const cut = new Set();
  const half = limit / 2;
  let base = 0;
  return {
    steps: 0,
    limit,
    charge(n) { this.steps += n; },
    /** The finding phase starts on its own half, whatever the helper summaries used. */
    startFindings() { base = this.steps; },
    spent() { return this.steps - base >= half; },
    exhausted() { return this.steps - base >= 2 * half; },
    cutAt(node) { cut.add((node.loc && node.loc.start && node.loc.start.line) || 0); },
    notChecked() {
      if (cut.size === 0) return null;
      return { reason: 'work_budget', lines: [...cut].sort((a, b) => a - b), steps: this.steps, limit };
    },
  };
}

function union(into, from) {
  let grew = false;
  for (const [k, v] of from) {
    if (!into.has(k)) { into.set(k, v); grew = true; }
  }
  return grew;
}

/** Statements after which control cannot reach the end of the list. */
function listTerminates(stmts) {
  return (stmts || []).some((s) => terminates(s));
}

function terminates(s) {
  if (!s) return false;
  if (JUMPS.has(s.type)) return true;
  if (s.type === 'BlockStatement') return listTerminates(s.body);
  if (s.type === 'IfStatement') return Boolean(s.alternate) && terminates(s.consequent) && terminates(s.alternate);
  return false;
}

const ownerOf = (key) => key.split(/[.[]/, 1)[0];

/** Drop every key (`u`, `u.href`, `u[]`) that belongs to one of `names`. */
function hide(env, names) {
  if (names.size === 0) return;
  for (const k of [...env.keys()]) if (names.has(ownerOf(k))) env.delete(k);
}

/** Put the outer meaning of `names` back after a scope that rebound them. */
function restore(env, names, outer) {
  if (names.size === 0) return;
  hide(env, names);
  for (const [k, v] of outer) if (names.has(ownerOf(k))) env.set(k, v);
}

/**
 * Every key the loop can add to the taint state, in the spelling `runStmts`
 * stores it under: assigned names, member paths (`o.url`), declared names,
 * pattern bindings and the `cfg.url` keys of an object-literal initialiser.
 */
function loopTargets(root, { memberPath, bindPatternNames, work }) {
  const keys = new Set();
  const addDeclarator = (d) => {
    for (const name of bindPatternNames(d.id)) keys.add(name);
    if (!d.id || d.id.type !== 'Identifier' || !d.init || d.init.type !== 'ObjectExpression') return;
    for (const p of d.init.properties || []) {
      const k = p.key && (p.key.type === 'Identifier' ? p.key.name : p.key.value);
      if (k !== undefined && k !== null) keys.add(`${d.id.name}.${k}`);
    }
  };
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n !== 'object') continue;
    if (Array.isArray(n)) { for (const c of n) stack.push(c); continue; }
    work.charge(1);
    if (n.type === 'AssignmentExpression') {
      const target = memberPath(n.left);
      if (target) keys.add(target);
    } else if (n.type === 'VariableDeclarator') addDeclarator(n);
    else if (n.type === 'ForOfStatement' || n.type === 'ForInStatement') {
      for (const name of bindPatternNames(n.left)) keys.add(name);
    }
    for (const k of Object.keys(n)) if (k !== 'loc') stack.push(n[k]);
  }
  return keys;
}

function createControlFlow({ runStmts, evalExpr, bindPatternNames, branchStmts, memberPath, work }) {
  const targetsOf = new WeakMap();
  let onlySource = null;

  /** A parameter-summary run follows one source: other taint must not mask it outside a loop. */
  function keepOnly(source) { onlySource = source; }

  function joinBack(env, state) {
    if (!onlySource) { union(env, state); return; }
    for (const [k, v] of state) if (v.source === onlySource && !env.has(k)) env.set(k, v);
  }

  function copy(env) {
    work.charge(1 + env.size);
    return new Map(env);
  }

  /** Names a `let` / `const` declaration in this list binds for the list's own block. */
  function lexicalNames(stmts) {
    const names = new Set();
    for (const s of stmts || []) {
      if (!s || s.type !== 'VariableDeclaration' || s.kind === 'var') continue;
      for (const d of s.declarations || []) for (const name of bindPatternNames(d && d.id)) names.add(name);
    }
    return names;
  }

  /** Run a block's statements on `env`; names the block declares do not outlive it. */
  function runScoped(stmts, env, derived, onSink, onReturn) {
    const own = lexicalNames(stmts);
    if (own.size === 0) { runStmts(stmts, env, derived, onSink, onReturn); return; }
    const outer = copy(env);
    const inner = new Map(derived);
    hide(env, own);
    for (const name of own) inner.delete(name);
    runStmts(stmts, env, inner, onSink, onReturn);
    restore(env, own, outer);
  }

  function runHead(node, env, derived, onSink, onReturn) {
    if (!node) return;
    const stmt = node.type === 'VariableDeclaration' ? node : { type: 'ExpressionStatement', expression: node };
    runStmts([stmt], env, derived, onSink, onReturn);
  }

  function bindElement(left, taint, env) {
    const pattern = left && left.type === 'VariableDeclaration' ? left.declarations[0] && left.declarations[0].id : left;
    for (const name of bindPatternNames(pattern)) {
      if (taint) env.set(name, taint); else env.delete(name);
    }
  }

  /** One walk of the loop on a copy of `state`; true when it added a name to `state`. */
  function walkPass(s, state, { each, elementTaint, derived, onSink, onReturn }) {
    const passEnv = copy(state);
    const passDerived = new Map(derived);
    if (each) bindElement(s.left, elementTaint, passEnv);
    if (s.type !== 'DoWhileStatement' && s.test) evalExpr(s.test, passEnv, passDerived, onSink);
    runScoped(branchStmts(s.body), passEnv, passDerived, onSink, onReturn);
    if (s.type === 'DoWhileStatement' && s.test) evalExpr(s.test, passEnv, passDerived, onSink);
    if (s.type === 'ForStatement') runHead(s.update, passEnv, passDerived, onSink, onReturn);
    return union(state, passEnv);
  }

  /**
   * The cap was hit while the state still grew: once per distinct live source,
   * taint every target the loop assigns and walk the body again, so sinks inside
   * the body and code after the loop both see the conservative state.
   */
  function runConservative(s, state, targets, ctx) {
    const sources = new Map([...state.values()].map((t) => [t.source, t]));
    const incoming = copy(state);
    for (const taint of sources.values()) {
      if (work.spent()) { work.cutAt(s); return; }
      const tainted = copy(incoming);
      for (const key of targets) if (!tainted.has(key)) tainted.set(key, taint);
      walkPass(s, tainted, ctx);
      union(state, tainted);
    }
  }

  function targetsFor(s) {
    if (!targetsOf.has(s)) targetsOf.set(s, loopTargets(s, { memberPath, bindPatternNames, work }));
    return targetsOf.get(s);
  }

  function runLoop(s, env, derived, onSink, onReturn) {
    const each = s.type === 'ForOfStatement' || s.type === 'ForInStatement';
    const own = lexicalNames([each ? s.left : s.init]);
    const state = copy(env);
    const loopDerived = new Map(derived);
    const elementTaint = each ? evalExpr(s.right, state, loopDerived, onSink) : null;
    hide(state, own);
    for (const name of own) loopDerived.delete(name);
    if (s.type === 'ForStatement') runHead(s.init, state, loopDerived, onSink, onReturn);
    const ctx = { each, elementTaint, derived: loopDerived, onSink, onReturn };
    let settled = !walkPass(s, state, ctx);
    if (!settled && !work.spent()) {
      const targets = targetsFor(s);
      const cap = Math.min(HARD_CAP, targets.size + 1);
      for (let pass = 1; pass < cap && !settled && !work.spent(); pass += 1) settled = !walkPass(s, state, ctx);
      if (!settled && !work.spent()) { runConservative(s, state, targets, ctx); settled = true; }
    }
    if (!settled) work.cutAt(s);
    hide(state, own);
    joinBack(env, state);
  }

  function runSwitch(s, env, derived, onSink, onReturn) {
    const base = copy(env);
    const baseDerived = new Map(derived);
    evalExpr(s.discriminant, base, baseDerived, onSink);
    const own = lexicalNames((s.cases || []).flatMap((c) => c.consequent || []));
    hide(base, own);
    for (const name of own) baseDerived.delete(name);
    const joined = new Map();
    let carry = null;
    for (const c of s.cases || []) {
      if (work.exhausted()) { work.cutAt(s); break; }
      const caseEnv = copy(base);
      if (carry) union(caseEnv, carry);
      const caseDerived = new Map(baseDerived);
      if (c.test) evalExpr(c.test, caseEnv, caseDerived, onSink);
      for (const stmt of c.consequent || []) {
        if (stmt && stmt.type === 'BlockStatement') runScoped(stmt.body, caseEnv, caseDerived, onSink, onReturn);
        else runStmts([stmt], caseEnv, caseDerived, onSink, onReturn);
      }
      carry = listTerminates(c.consequent) ? null : caseEnv;
      work.charge(caseEnv.size);
      union(joined, caseEnv);
    }
    hide(joined, own);
    joinBack(env, joined);
  }

  function runLabeled(s, env, derived, onSink, onReturn) {
    if (s.body && CONTROL_FLOW_TYPES.has(s.body.type)) { run(s.body, env, derived, onSink, onReturn); return; }
    const state = copy(env);
    runScoped(branchStmts(s.body), state, new Map(derived), onSink, onReturn);
    joinBack(env, state);
  }

  function run(s, env, derived, onSink, onReturn) {
    if (work.exhausted()) work.cutAt(s);
    else if (s.type === 'SwitchStatement') runSwitch(s, env, derived, onSink, onReturn);
    else if (s.type === 'LabeledStatement') runLabeled(s, env, derived, onSink, onReturn);
    else runLoop(s, env, derived, onSink, onReturn);
  }

  return { run, keepOnly };
}

module.exports = { createControlFlow, createWork, CONTROL_FLOW_TYPES, WORK_LIMIT };
