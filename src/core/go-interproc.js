'use strict';

/**
 * Bounded same-package interprocedural flow for the Go prover.
 *
 * A function summary answers two questions about a plain package function:
 *   retParams  which parameters can flow to a return value, and
 *   sinkParams which parameters can reach a taint sink (exec, SQL, path) inside it.
 *
 * Summaries are the least fixed point of a monotone iteration that starts from
 * "nothing flows", so a missing summary can only lose a finding, never invent
 * one. The iteration is bounded (rounds, function count, function size). When a
 * bound stops the analysis the flow is reported NOT CHECKED in
 * `interprocedural.notChecked`, never silently dropped.
 */

const path = require('node:path');
const { isTestPath } = require('./test-paths');
const { funcLiteralBody } = require('./go-block-walker');

const MAX_FUNCS = 1500;
const MAX_FN_TOKENS = 4000;
const MAX_ROUNDS = 8;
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
        fns.push({ name: name.value, params: pn.names, types: pn.types, start: j + 1, end: pairs[j], nameIdx: i + 1 });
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

// Bodies of the func literals inside a function: their `return` is not the function's own.
function literalBodies(tokens, start, end, pairs) {
  const out = [];
  for (let i = start; i < end; i += 1) { const b = funcLiteralBody(tokens, i, end, pairs); if (b >= 0) { out.push([b, pairs[b]]); i = pairs[b]; } }
  return out;
}

// Called from analyzeBlock for every statement while a function body is being summarised.
function noteStatement(tokens, s, e, pairs, imp, ctx, h) {
  if (!ctx.collect || tokens[s].type !== 'ident') return;
  const v = tokens[s].value;
  if (v === 'switch') {
    const tag = tokens[s + 1];
    ctx.switchTag = tag && tag.type === 'ident' && tokens[s + 2] && tokens[s + 2].value === '{' ? tag.value : null;
    ctx.switchEnd = ctx.switchTag ? pairs[s + 2] : -1; // an allow-list case proves nothing after its switch closes
  } else if (v === 'case' || v === 'default') {
    let colon = s + 1;
    while (colon < e && tokens[colon].value !== ':') { if ('([{'.includes(tokens[colon].value) && pairs[colon] > colon) colon = pairs[colon]; colon += 1; }
    const lits = v === 'case' ? h.splitTopLevel(tokens, s + 1, colon, pairs, ',') : [];
    ctx.allowCase = lits.length > 0 && lits.every(([a, b]) => h.isPureStr(tokens, a, b));
    if (colon + 1 < e) noteStatement(tokens, colon + 1, e, pairs, imp, ctx, h);
  } else if (v === 'return' && !ctx.collect.literals.some(([o, c]) => s > o && s < c)) {
    for (const [a, b] of h.splitTopLevel(tokens, s + 1, e, pairs, ',')) {
      const [ra, rb] = h.trimRange(tokens, a, b);
      if (ctx.allowCase && s < ctx.switchEnd && rb - ra === 1 && tokens[ra].value === ctx.switchTag) continue;
      if (h.exprTaintSource(tokens, ra, rb, pairs, ctx.scope, imp)) ctx.collect.ret = true;
    }
  }
}

function noteUnchecked(ip, t) {
  if (!ip.notChecked.some((n) => n.line === t.line && n.callee === t.value)) ip.notChecked.push({ line: t.line, callee: t.value, reason: ip.unsummarised.get(t.value) });
}

// Taint of a call to a summarised package function: null when the call is not one.
// `withParams` also follows the advisory string-parameter names (never a proven source).
function callTaint(tokens, i, end, pairs, scope, imp, h, withParams = false) {
  const ip = scope.ip;
  const t = tokens[i];
  if (!ip || t.type !== 'ident' || (i > 0 && tokens[i - 1].value === '.') || i + 1 >= end || tokens[i + 1].value !== '(' || pairs[i + 1] <= i + 1) return null;
  const sum = ip.fns.get(t.value);
  if (!sum && !ip.unsummarised.has(t.value)) return null;
  const close = pairs[i + 1];
  const args = h.splitTopLevel(tokens, i + 2, close, pairs, ',');
  for (let k = 0; k < args.length; k += 1) {
    const src = h.exprTaintSource(tokens, args[k][0], args[k][1], pairs, scope, imp, withParams);
    if (!src) continue;
    if (!sum) { if (!withParams) noteUnchecked(ip, t); return { src, next: close }; }
    if (sum.retParams.has(k)) return { src, next: close };
  }
  return { src: null, next: close };
}

// A tainted argument into a package function whose parameter reaches a sink.
function wrapperSinks(tokens, i, end, pairs, imp, ctx, h) {
  const ip = ctx.scope.ip;
  const t = tokens[i];
  if (!ip || t.type !== 'ident' || (i > 0 && tokens[i - 1].value === '.') || i + 3 > end || tokens[i + 1].value !== '(' || pairs[i + 1] <= i + 1) return [];
  const sum = ip.fns.get(t.value);
  if (sum ? sum.sinkParams.size === 0 : !ip.unsummarised.has(t.value)) return []; // the common case: no helper sink here, no argument parsing
  const args = h.splitTopLevel(tokens, i + 2, pairs[i + 1], pairs, ',');
  if (!sum && ip.unsummarised.has(t.value) && args.some(([a, b]) => h.exprTaintSource(tokens, a, b, pairs, ctx.scope, imp))) noteUnchecked(ip, t);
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

const sig = (sum) => JSON.stringify([[...sum.retParams], [...sum.sinkParams].map(([k, v]) => [k, v.length])]);

function summariseParam(tokens, pairs, imp, fn, idx, h, ip, sum) {
  const pname = fn.params[idx];
  const ctx = h.mkCtx(fn.start, h.isSensitiveName(fn.name));
  ctx.scope.ip = ip;
  ctx.collect = { ret: false, literals: fn.literals };
  const marker = `param:${fn.name}.${pname}`;
  ctx.scope.tainted.set(pname, marker);
  const found = [];
  h.analyzeBlock(tokens, fn.start, fn.end, pairs, imp, ctx, found);
  if (ctx.collect.ret) sum.retParams.add(idx);
  const hit = found.filter((f) => f.source === marker && SINK_RULES.has(f.rule));
  if (!hit.length) return;
  const cur = sum.sinkParams.get(idx) || [];
  for (const f of hit) if (!cur.some((c) => c.rule === f.rule && c.sink === f.sink)) cur.push({ rule: f.rule, sink: f.sink });
  sum.sinkParams.set(idx, cur);
}

// Round 1 visits every function; later rounds only the functions that mention a function whose summary just changed.
function summarise(tokens, pairs, imp, fns, h, ip) {
  for (const fn of fns) { fn.idents = new Set(tokens.slice(fn.start, fn.end).filter((t) => t.type === 'ident').map((t) => t.value)); fn.literals = literalBodies(tokens, fn.start, fn.end, pairs); }
  let dirty = null;
  let stable = false;
  for (let round = 0; round < MAX_ROUNDS && !stable; round += 1) {
    const changed = new Set();
    for (const fn of fns) {
      if (ip.unsummarised.has(fn.name) || (dirty && ![...dirty].some((n) => fn.idents.has(n)))) continue;
      const sum = ip.fns.get(fn.name);
      const before = sig(sum);
      fn.params.forEach((pname, idx) => { if (pname && pname !== '_' && fn.idents.has(pname)) summariseParam(tokens, pairs, imp, fn, idx, h, ip, sum); });
      if (sig(sum) !== before) changed.add(fn.name);
    }
    stable = changed.size === 0;
    dirty = changed;
  }
  if (!stable) ip.notes.push(`interprocedural depth bound (${MAX_ROUNDS} rounds) reached: deeper helper chains were not followed`);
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

function buildInterproc(tokens, pairs, imp, h) {
  const ip = { fns: new Map(), unsummarised: new Map(), notChecked: [], notes: [], refs: new Map(), seeds: new Map() };
  const all = findFunctions(tokens, pairs, h);
  const counts = new Map();
  for (const f of all) counts.set(f.name, (counts.get(f.name) || 0) + 1);
  const fns = [];
  for (const f of all) {
    if (counts.get(f.name) > 1) ip.unsummarised.set(f.name, 'duplicate function name in package');
    else if (fns.length >= MAX_FUNCS) ip.unsummarised.set(f.name, `more than ${MAX_FUNCS} functions`);
    else if (f.end - f.start > MAX_FN_TOKENS) ip.unsummarised.set(f.name, `function body over ${MAX_FN_TOKENS} tokens`);
    else { fns.push(f); ip.fns.set(f.name, { retParams: new Set(), sinkParams: new Map() }); }
  }
  ip.refs = valueRefs(tokens, fns);
  summarise(tokens, pairs, imp, fns, h, ip);
  ip.notChecked = []; // entries from summarising use package-wide coordinates; only the real per-file pass reports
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

// One summary set per directory (a Go package), built from its non-test files; too large a package is analysed per file.
function packageSummaries(texts, h) {
  const byDir = new Map();
  for (const { rel, tokens } of texts) if (!isTestPath(rel)) byDir.set(path.posix.dirname(rel), [...(byDir.get(path.posix.dirname(rel)) || []), tokens]);
  const out = new Map();
  for (const [dir, toks] of byDir) {
    const t = toks.flat();
    if (toks.length < 2 || t.length > 400000) continue;
    const pr = h.buildPairMap(t);
    out.set(dir, buildInterproc(t, pr, h.parseGoImports(t, pr), h));
  }
  return out;
}

module.exports = { buildInterproc, noteStatement, callTaint, wrapperSinks, seedCallbackParams, packageSummaries };
