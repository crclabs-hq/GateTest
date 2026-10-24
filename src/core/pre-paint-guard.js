'use strict';
/**
 * The pre-paint guard analysis behind perf:render-blocking
 * (src/modules/performance.js _isPrePaintRootWriter): does a script's own
 * evaluation write the root element (`document.documentElement`), and — for
 * the exemption — is that ALL it does, at top level and in every same-file
 * function it runs?
 */
const { maskSource } = require('./source-strip');
const { createLifetimeOracle } = require('./listener-lifetime');
const { matchBackward } = require('./js-functions');

/**
 * Does evaluating this script write the root element (directly or via a
 * same-file function it calls)? With `guardOnly`, also: is that ALL its
 * top-level work (see _isPrePaintRootWriter)?
 *
 * Every call site is indexed once; the writers are closed over their
 * same-file callers by a worklist — each call site is visited once per
 * writer it names, so a long same-file call chain is linear, not one
 * promotion per pass (review of #6978: 74 s for a 400-function chain).
 */
function writesRootAtEvaluation(raw, rel, { guardOnly = false } = {}) {
  const masked = maskSource(raw, rel);
  const oracle = createLifetimeOracle(masked, raw);
  const ROOT_WRITE = /\bdocument\s*\.\s*documentElement\s*\.\s*(?:(?:dataset|style)\s*(?:\.\s*[\w$]+|\[[^\]]*\])\s*=(?!=)|className\s*=(?!=)|classList\s*\.\s*(?:add|remove|toggle|replace)\s*\(|setAttribute\s*\(|style\s*\.\s*setProperty\s*\()/g;
  const rootWrites = [];
  let m;
  while ((m = ROOT_WRITE.exec(masked)) !== null) rootWrites.push({ start: m.index, end: m.index + m[0].length });
  if (rootWrites.length === 0) return false;

  // One pass over the file: every `name(` with its qualifier.
  const definitions = new Set(oracle.functions().map((fn) => fn.nameAt).filter((n) => n != null));
  const calls = [];
  const byName = new Map();
  const CALL = /([A-Za-z_$][\w$]*)\s*\(/g;
  while ((m = CALL.exec(masked)) !== null) {
    const at = m.index;
    const before = masked.slice(Math.max(0, at - 60), at);
    if (definitions.has(at) || /\bfunction\s*\*?\s*$/.test(before)) continue;
    const qual = /([A-Za-z_$][\w$]*|[)\]])\s*\.\s*$/.exec(before);
    const call = { at, name: m[1], qualifier: qual ? qual[1] : null };
    calls.push(call);
    if (!byName.has(call.name)) byName.set(call.name, []);
    byName.get(call.name).push(call);
  }
  // Calls of a writer: by its bare name, or qualified by the object that
  // owns it (`theme.apply(…)`) — never by any `.apply(`.
  const callsOf = (fn) => (byName.get(fn.name) || [])
    .filter((c) => c.qualifier == null || (fn.owner && c.qualifier === fn.owner.name));

  const writers = new Set();
  const queue = [];
  const promote = (fn) => { if (fn && fn.name && !writers.has(fn)) { writers.add(fn); queue.push(fn); } };
  let writesAtEvaluation = false;
  for (const w of rootWrites) {
    if (oracle.runsAtEvaluation(w.start)) writesAtEvaluation = true;
    else promote(oracle.enclosingFunction(w.start));
  }
  const writerCalls = new Set();
  while (queue.length) {
    const fn = queue.shift();
    for (const c of callsOf(fn)) {
      writerCalls.add(c);
      if (oracle.runsAtEvaluation(c.at)) writesAtEvaluation = true;
      else promote(oracle.enclosingFunction(c.at));
    }
  }
  if (!writesAtEvaluation) return false;
  if (!guardOnly) return true;

  // A guard does nothing but the guard — at top level AND in every
  // function that top level runs, transitively (review of #6978, round 2:
  // a loop or a loader inside a function the guard calls slipped). Fail
  // closed: anything not shown to be guard work disqualifies the script.
  const fns = oracle.functions();
  const fnsByName = new Map();
  for (const fn of fns) {
    if (!fn.name) continue;
    if (!fnsByName.has(fn.name)) fnsByName.set(fn.name, []);
    fnsByName.get(fn.name).push(fn);
  }
  const inRootWrite = (at) => rootWrites.some((w) => at >= w.start && at < w.end);
  const CONTROL = new Set(['if', 'switch', 'catch', 'return', 'typeof', 'function']);
  // Platform lookups a guard may make — the real globals only, never a
  // same-file function or an arbitrary object with a method of that name.
  const isPlatformCall = (c) => {
    if (c.name === 'addEventListener') return true;
    if (c.name === 'matchMedia') return !fnsByName.has('matchMedia') && (c.qualifier == null || /^(?:window|globalThis|self)$/.test(c.qualifier));
    if (/^(?:getItem|setItem|removeItem)$/.test(c.name)) return c.qualifier === 'localStorage' || c.qualifier === 'sessionStorage';
    if (c.qualifier === 'console') return /^(?:log|info|warn|error|debug)$/.test(c.name);
    if (c.qualifier === 'JSON') return c.name === 'parse' || c.name === 'stringify';
    return false;
  };
  const targetsOf = (c) => (fnsByName.get(c.name) || [])
    .filter((fn) => c.qualifier == null || (fn.owner && c.qualifier === fn.owner.name));
  const reached = new Set();
  const queue2 = [];
  const edges = new Map(); // reached function → same-file functions it calls
  const allowed = (c, from) => {
    if (c.name === 'for' || c.name === 'while') return false;
    if (CONTROL.has(c.name) || inRootWrite(c.at) || isPlatformCall(c)) return true;
    if ((c.name === 'call' || c.name === 'apply') && c.qualifier === ')') return true;
    const targets = targetsOf(c);
    if (targets.length === 0) return false;
    if (from) {
      if (!edges.has(from)) edges.set(from, new Set());
      for (const t of targets) edges.get(from).add(t);
    }
    for (const t of targets) if (!reached.has(t)) { reached.add(t); queue2.push(t); }
    return true;
  };
  // A call whose callee is not a name — `(heavy)()`, `[heavy][0]()`,
  // `tasks[k]()`, `make()()` — cannot be resolved by the index, so it is
  // not shown to be guard work (review of #6978, round 3). An IIFE's own
  // `(function(){…})()` is the one `)(` that is: the parenthesis closes a
  // function expression. `if (x) (y)` is a statement, not a call.
  const indirect = [];
  const INDIRECT = /[)\]]\s*\(/g;
  while ((m = INDIRECT.exec(masked)) !== null) {
    if (masked[m.index] === ')') {
      const open = matchBackward(masked, m.index);
      if (open >= 0 && /\b(?:if|while|for|switch|catch|with)\s*$/.test(masked.slice(Math.max(0, open - 10), open))) continue;
      if (open >= 0 && fns.some((fn) => fn.head > open && fn.head <= open + 20 && fn.bodyEnd < m.index)) continue;
    }
    indirect.push(m.index);
  }
  // A function handed to addEventListener runs later, not while the
  // script is evaluated (theme.js's load handler wiring the toggle).
  const isHandler = (fn) => /addEventListener\s*\(\s*[^,()]*,\s*(?:async\s*)?$/.test(masked.slice(Math.max(0, fn.head - 120), fn.head));
  const deferredWithin = (at, owner) => {
    for (let fn = oracle.enclosingFunction(at); fn && fn !== owner; fn = oracle.enclosingFunction(fn.head)) {
      if (isHandler(fn)) return true;
    }
    return false;
  };
  const DO = /\bdo\s*\{/g;
  for (const c of calls) {
    if (oracle.runsAtEvaluation(c.at) && !allowed(c, null)) return false;
  }
  if (indirect.some((at) => oracle.runsAtEvaluation(at))) return false;
  while ((m = DO.exec(masked)) !== null) if (oracle.runsAtEvaluation(m.index)) return false;
  while (queue2.length) {
    const fn = queue2.shift();
    for (const c of calls) {
      if (c.at <= fn.bodyStart || c.at > fn.bodyEnd || deferredWithin(c.at, fn)) continue;
      if (!allowed(c, fn)) return false;
    }
    if (indirect.some((at) => at > fn.bodyStart && at <= fn.bodyEnd && !deferredWithin(at, fn))) return false;
    DO.lastIndex = fn.bodyStart;
    while ((m = DO.exec(masked)) !== null && m.index <= fn.bodyEnd) {
      if (!deferredWithin(m.index, fn)) return false;
    }
  }
  // Recursion — a function that reaches itself, directly or through
  // others — runs an unbounded number of times: not guard work.
  const state = new Map(); // 1 = on the current path, 2 = done
  const cyclic = (fn) => {
    state.set(fn, 1);
    for (const t of edges.get(fn) || []) {
      if (state.get(t) === 1) return true;
      if (!state.has(t) && cyclic(t)) return true;
    }
    state.set(fn, 2);
    return false;
  };
  for (const fn of reached) if (!state.has(fn) && cyclic(fn)) return false;
  return true;
}

module.exports = { writesRootAtEvaluation };
