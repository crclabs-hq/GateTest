'use strict';

/**
 * Bounded same-package interprocedural flow for the Go prover.
 *
 * Two separate answers about a plain package function, with opposite failure directions:
 *   sinkParams  which parameters can reach a taint sink (exec, SQL, path) inside it. Only ADDS
 *               findings; a missing summary loses one, never invents one.
 *   clean       a proof (go-clean-returns.js) of which parameters it can return. Only a proof may
 *               REMOVE argument taint from a call; without one the taint passes through.
 *
 * sinkParams is the least fixed point of a monotone iteration that starts from "nothing flows",
 * bounded by rounds, function count, function size and total tokens analysed (counters, not clocks).
 * A bound hit marks the parameters it left unfollowed (`open`); a tainted argument into one is
 * reported not checked at the call, through any number of wrappers, never silently dropped.
 */

const path = require('node:path');
const { isTestPath } = require('./test-paths');
const { proveReturns, nonCallNames } = require('./go-clean-returns');

const MAX_FUNCS = 1500;
const MAX_FN_TOKENS = 4000;
const MAX_ROUNDS = 8;
const MAX_WORK_FACTOR = 12; // tokens analysed for summaries, per token of the package
const MIN_WORK = 200000;
const MAX_PACKAGE_TOKENS = 400000;
const MAX_CALL_DEPTH = 200; // nested proven calls; a deeper one keeps its argument taint, as with no proof
const SINK_RULES = new Set(['security:go-exec-command', 'security:go-sql-concat', 'security:go-path-traversal']);
const CALLBACK_RULE = 'security:go-exec-command';
// A parameter of one of these types IS the request (net/http, gin, echo, fiber): untrusted by construction.
const REQUEST_TYPE = /^\*?(http\.Request|gin\.Context|echo\.Context|fiber\.Ctx)$/;
// A struct field named like this registers a request handler (go-test-bench `Handler: execHandler`).
const HANDLER_FIELD = /^Handler(Func)?$/;

function paramNames(tokens, open, close, pairs, h) {
  const parts = h.splitTopLevel(tokens, open + 1, close, pairs, ',').map(([a, b]) => h.trimRange(tokens, a, b));
  const names = new Array(parts.length).fill(null);
  const types = new Array(parts.length).fill('');
  let typed = false;
  let lastType = '';
  for (let k = parts.length - 1; k >= 0; k -= 1) {
    const [a, b] = parts[k];
    if (b - a >= 2 && tokens[a].type === 'ident') { names[k] = tokens[a].value; typed = true; lastType = tokens.slice(a + 1, b).map((x) => x.value).join(''); types[k] = lastType; }
    else if (b - a === 1 && typed && tokens[a].type === 'ident') { names[k] = tokens[a].value; types[k] = lastType; }
  }
  return { names, types };
}

function findFunctions(tokens, pairs, h) {
  const fns = [];
  for (let i = 0; i < tokens.length;) {
    const t = tokens[i];
    if (t.type !== 'ident' || t.value !== 'func') { i += 1; continue; }
    const name = tokens[i + 1];
    const open = tokens[i + 2];
    let j = i + 1;
    if (name && name.type === 'ident' && open && open.value === '(' && pairs[i + 2] > i + 2) {
      j = pairs[i + 2] + 1;
      while (j < tokens.length && tokens[j].value !== '{' && tokens[j].type !== 'newline' && tokens[j].value !== ';') { if (tokens[j].value === '(' && pairs[j] > j) j = pairs[j]; j += 1; }
      if (j < tokens.length && tokens[j].value === '{' && pairs[j] > j) {
        const pn = paramNames(tokens, i + 2, pairs[i + 2], pairs, h);
        fns.push({ name: name.value, params: pn.names, types: pn.types, variadic: tokens.slice(i + 3, pairs[i + 2]).some((x) => x.value === '...'), start: j + 1, end: pairs[j], nameIdx: i + 1 });
        i = pairs[j] + 1; continue;
      }
    } else if (tokens[i + 1] && tokens[i + 1].value === '(' && pairs[i + 1] > i + 1) {
      j = pairs[i + 1] + 1;
      while (j < tokens.length && tokens[j].value !== '{' && tokens[j].type !== 'newline' && tokens[j].value !== ';') { if (tokens[j].value === '(' && pairs[j] > j) j = pairs[j]; j += 1; }
      if (j < tokens.length && tokens[j].value === '{' && pairs[j] > j) { i = pairs[j] + 1; continue; }
    }
    i += 1;
  }
  return fns;
}

const shadowKind = (scope, name) => (scope.shadow || scope.ip.shadow).get(name);

// Taint of a call to a function proven to return only some parameters: null when there is no proof,
// and then the caller reads the arguments as before.
function callTaint(tokens, i, end, pairs, scope, imp, h, withParams = false) {
  const t = tokens[i];
  if (!scope.ip || t.type !== 'ident' || (i > 0 && tokens[i - 1].value === '.') || i + 1 >= end || tokens[i + 1].value !== '(' || pairs[i + 1] <= i + 1) return null;
  const proof = scope.ip.clean.get(t.value);
  if (!proof || scope.noProofs || (scope.callDepth || 0) >= MAX_CALL_DEPTH || shadowKind(scope, t.value)) return null;
  const args = h.splitTopLevel(tokens, i + 2, pairs[i + 1], pairs, ',');
  if (args.length !== proof.arity) return null;
  scope.callDepth = (scope.callDepth || 0) + 1;
  let src = null;
  for (const k of proof.deps) src = src || h.exprTaintSource(tokens, args[k][0], args[k][1], pairs, scope, imp, withParams);
  scope.callDepth -= 1;
  return { src };
}

// A tainted argument into a package function whose parameter reaches a sink.
function wrapperSinks(tokens, i, end, pairs, imp, ctx, h) {
  const ip = ctx.scope.ip;
  const t = tokens[i];
  if (!ip || t.type !== 'ident' || (i > 0 && tokens[i - 1].value === '.') || i + 3 > end || tokens[i + 1].value !== '(' || pairs[i + 1] <= i + 1) return [];
  const sum = ip.fns.get(t.value);
  if (shadowKind(ctx.scope, t.value) === 'decl') return [];
  const why = ip.unsummarised.get(t.value) || (sum && sum.partial);
  if (!why && (!sum || (sum.sinkParams.size === 0 && sum.open.size === 0))) return []; // the common case: no helper sink here, no argument parsing
  const args = h.splitTopLevel(tokens, i + 2, pairs[i + 1], pairs, ',');
  for (let k = 0; k < args.length; k += 1) {
    const reason = why || (sum && sum.open.get(k));
    const src = reason && h.exprTaintSource(tokens, args[k][0], args[k][1], pairs, ctx.scope, imp);
    if (src && !ctx.unchecked.some((n) => n.line === t.line && n.callee === t.value && n.src === src)) ctx.unchecked.push({ line: t.line, callee: t.value, src, reason: why ? `${t.value}(): ${reason}` : `${t.value}() -> ${reason}`.slice(0, 200) });
  }
  if (!sum || sum.sinkParams.size === 0) return [];
  const out = [];
  for (const [idx, sinks] of sum.sinkParams) {
    if (!args[idx]) continue;
    const src = h.exprTaintSource(tokens, args[idx][0], args[idx][1], pairs, ctx.scope, imp);
    if (src) for (const s of sinks) out.push({ rule: s.rule, line: t.line, src, sink: s.sink.includes(`${t.value}() ->`) ? s.sink : `${t.value}() -> ${s.sink}` }); // recursion must not grow the chain forever
  }
  // one finding per rule per call: the shortest sink chain names it
  return [...new Map(out.sort((x, y) => x.sink.length - y.sink.length).reverse().map((o) => [o.rule, o])).values()];
}

const sinkCount = (sum) => [...sum.sinkParams.values()].reduce((n, v) => n + v.length, sum.open.size);

// Analyse one function body with the given parameters tainted; returns its sink findings.
function analyseBody(tokens, pairs, imp, fn, idxs, h, ip) {
  const ctx = h.mkCtx(fn.start, h.isSensitiveName(fn.name));
  ctx.scope.ip = ip;
  for (const k of idxs) ctx.scope.tainted.set(fn.params[k], `param:${fn.name}.${fn.params[k]}`);
  const found = [];
  h.analyzeBlock(tokens, fn.start, fn.end, pairs, imp, ctx, found);
  ip.analyses += 1;
  ip.work += fn.end - fn.start;
  return { sinks: found.filter((f) => SINK_RULES.has(f.rule)), open: ctx.unchecked };
}

// One analysis with every parameter tainted; only when it reports a sink are the parameters told apart.
function summariseFn(tokens, pairs, imp, fn, h, ip, sum) {
  const idxs = fn.used;
  const mine = (src) => src.startsWith(`param:${fn.name}.`);
  const all = analyseBody(tokens, pairs, imp, fn, idxs, h, ip);
  const joint = all.sinks.filter((f) => mine(f.source));
  const open = all.open.filter((n) => n.src && mine(n.src));
  if (!joint.length && !open.length) return;
  for (const k of idxs) {
    const marker = `param:${fn.name}.${fn.params[k]}`;
    const own = idxs.length === 1 ? all : analyseBody(tokens, pairs, imp, fn, [k], h, ip);
    const hit = own.sinks.filter((f) => f.source === marker);
    const left = own.open.find((n) => n.src === marker);
    if (left && !sum.open.has(k)) sum.open.set(k, left.reason);
    const cur = sum.sinkParams.get(k) || [];
    for (const f of hit) if (!cur.some((c) => c.rule === f.rule && c.sink === f.sink)) cur.push({ rule: f.rule, sink: f.sink });
    if (cur.length) sum.sinkParams.set(k, cur);
  }
}

// A bound was hit: every function still queued, and everything that calls one, has an unfinished summary.
function leaveOpen(ip, queue, callers, reason) {
  ip.notes.push(reason);
  const pending = [...queue];
  while (pending.length) {
    const fn = pending.pop();
    const sum = ip.fns.get(fn.name);
    if (sum.partial) continue;
    sum.partial = reason;
    pending.push(...(callers.get(fn.name) || []));
  }
}

// Only a function that names a sink call, or calls a function whose summary has one, can have a sink parameter.
function summarise(tokens, pairs, imp, fns, h, ip) {
  let queue = new Set();
  const callers = new Map();
  for (const fn of fns) {
    const idents = new Set();
    for (let i = fn.start; i < fn.end; i += 1) if (tokens[i].type === 'ident') idents.add(tokens[i].value);
    fn.used = fn.params.flatMap((p, k) => (p && p !== '_' && idents.has(p) ? [k] : []));
    if (!fn.used.length) continue;
    for (const id of idents) if (ip.fns.has(id)) { if (!callers.has(id)) callers.set(id, []); callers.get(id).push(fn); }
    if ([...h.sinkNames].some((n) => idents.has(n)) || [...idents].some((n) => ip.unsummarised.has(n))) queue.add(fn);
  }
  const budget = Math.max(MIN_WORK, MAX_WORK_FACTOR * tokens.length);
  for (let round = 0; queue.size; round += 1) {
    if (round >= MAX_ROUNDS) { leaveOpen(ip, queue, callers, `interprocedural depth bound (${MAX_ROUNDS} rounds) reached: deeper helper chains were not followed`); return; }
    const next = new Set();
    for (const fn of queue) {
      if (ip.work > budget) { leaveOpen(ip, [...queue, ...next], callers, `interprocedural work bound (${budget} tokens) reached: remaining helper sinks were not followed`); return; }
      const sum = ip.fns.get(fn.name);
      const before = sinkCount(sum);
      summariseFn(tokens, pairs, imp, fn, h, ip, sum);
      if (sinkCount(sum) !== before) for (const c of callers.get(fn.name) || []) next.add(c);
    }
    queue = next;
  }
}

// A function referenced as a value (registered callback) has callers we cannot see.
function valueRefs(tokens, fns) {
  const names = new Set(fns.map((f) => f.name));
  const decl = new Set(fns.map((f) => f.nameIdx));
  const refs = new Map(); // name -> true when registered through a Handler field
  tokens.forEach((t, i) => {
    if (t.type !== 'ident' || !names.has(t.value) || decl.has(i)) return;
    const prev = i > 0 ? tokens[i - 1].value : '';
    const next = tokens[i + 1] ? tokens[i + 1].value : '';
    if (prev !== '.' && prev !== 'func' && next !== '(' && next !== ':=' && next !== '=') refs.set(t.value, (refs.get(t.value) || (prev === ':' && i > 1 && HANDLER_FIELD.test(tokens[i - 2].value))) === true);
  });
  return refs;
}

const shadowedNames = (tokens, pairs, ip) => nonCallNames(tokens, pairs, (n) => ip.fns.has(n));

function buildInterproc(tokens, pairs, imp, h, foreign = new Map()) {
  const ip = { fns: new Map(), clean: new Map(), shadow: new Map(), analyses: 0, work: 0, unsummarised: new Map(foreign), notes: [], refs: new Map(), seeds: new Map() };
  const all = findFunctions(tokens, pairs, h);
  const counts = new Map();
  for (const f of all) counts.set(f.name, (counts.get(f.name) || 0) + 1);
  const fns = [];
  for (const f of all) {
    ip.unsummarised.delete(f.name);
    if (counts.get(f.name) > 1) ip.unsummarised.set(f.name, 'duplicate function name in package');
    else if (fns.length >= MAX_FUNCS) ip.unsummarised.set(f.name, `more than ${MAX_FUNCS} functions`);
    else if (f.end - f.start > MAX_FN_TOKENS) ip.unsummarised.set(f.name, `function body over ${MAX_FN_TOKENS} tokens`);
    else { fns.push(f); ip.fns.set(f.name, { sinkParams: new Map(), open: new Map(), partial: null }); }
  }
  ip.refs = valueRefs(tokens, fns);
  ip.shadow = shadowedNames(tokens, pairs, ip);
  for (const f of fns) { const proof = proveReturns(tokens, pairs, f, h); if (proof) ip.clean.set(f.name, proof); }
  summarise(tokens, pairs, imp, fns, h, ip);
  for (const f of fns) {
    const sum = ip.fns.get(f.name);
    if (!ip.refs.has(f.name)) continue;
    // Only a known request-handler shape has callers we know to be untrusted; any other value-referenced function keeps clean params.
    const viaField = ip.refs.get(f.name);
    const seeded = f.params.filter((p, idx) => p && (viaField || REQUEST_TYPE.test(f.types[idx])) && (sum.sinkParams.get(idx) || []).some((s) => s.rule === CALLBACK_RULE));
    if (seeded.length) ip.seeds.set(f.name, seeded);
  }
  return ip;
}

function seedCallbackParams(ip, fnName, scope) {
  for (const p of (ip && ip.seeds.get(fnName)) || []) scope.tainted.set(p, `callback-param:${fnName}.${p}`);
}

/** One line per place a bound left something unread: the result's `notChecked`. */
function uncheckedLines(entries) {
  return [...new Set(entries.map((n) => `line ${n.line}: ${n.reason}`))];
}

// One summary set per directory (a Go package), built from its non-test files. Too large a package is
// analysed per file, and the functions of its other files are named as not summarised.
function packageSummaries(texts, h) {
  const byDir = new Map();
  for (const { rel, tokens } of texts) if (!isTestPath(rel)) byDir.set(path.posix.dirname(rel), [...(byDir.get(path.posix.dirname(rel)) || []), tokens]);
  const out = new Map();
  for (const [dir, toks] of byDir) {
    const t = toks.flat();
    if (toks.length < 2) continue;
    const pr = h.buildPairMap(t);
    if (t.length > MAX_PACKAGE_TOKENS) out.set(dir, { foreign: new Map(findFunctions(t, pr, h).map((f) => [f.name, `package over ${MAX_PACKAGE_TOKENS} tokens, analysed file by file`])) });
    else out.set(dir, { ip: buildInterproc(t, pr, h.parseGoImports(t, pr), h) });
  }
  return out;
}

module.exports = { buildInterproc, shadowedNames, callTaint, wrapperSinks, seedCallbackParams, packageSummaries, uncheckedLines };
