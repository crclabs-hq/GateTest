'use strict';
/**
 * Runner calls for forensic-stub-outcome.js: which calls start a subprocess,
 * what command their arguments name (one hop through a same-function array
 * literal), whether a failure already throws, whether it is swallowed, and the
 * words of the log lines around it. Every look is bounded by ctx.budget.
 */

const { nameWords } = require('../core/guarded-catch');
const P = require('./forensic-stub-outcome-parse');

const PRIMITIVES = new Set([
  'execFile', 'execFileSync', 'exec', 'execSync', 'spawn', 'spawnSync', 'execa', 'execaSync', 'execaCommand', 'execaNode',
  'execa.sync', 'execaCommandSync',
]);
const RUNNER_NAMES = new Set(['run', 'exec', 'sh', 'shell', 'spawn', 'cmd', 'command', 'execute']);
const SYNC_THROWERS = new Set(['execFileSync', 'execSync', 'execaSync', 'execa.sync', 'execaCommandSync']);
const EXEC_BASES = new Set(['exec', 'exec file', 'execa', 'execa command']);
const SUFFIX = new Set(['async', 'p', 'promise', 'promisified']);
const PAST_RE = /\b(?:stopped|removed|deleted|killed|drained|terminated|closed)\b/i;
const FAIL_RE = /\b(?:not|never|fail(?:ed|s|ure)?|could not|cannot|unable|error|unsuccessful)\b|n't\b|\bun(?:stopped|removed|deleted|killed)\b/i;
const LOG_LINE_RE = /\b(?:log|logger|console|append\w*|emit|info|warn|send|json|return|push|status)\b/;
const NO_THROW_RE = /\.nothrow\b|\bnothrow\s*[:(]|\breject\s*:\s*false/;

function execBase(last) {
  const w = nameWords(last);
  while (w.length > 1 && SUFFIX.has(w[w.length - 1])) w.pop();
  return w.join(' ');
}

function isRunner(ctx, call) {
  if (call.tagged) return true;
  const c = call.callee; const last = c.split('.').pop();
  if (PRIMITIVES.has(c) || PRIMITIVES.has(last) || RUNNER_NAMES.has(last)) return true;
  return EXEC_BASES.has(execBase(last)) || ctx.promisified.has(last) || ctx.wrappers.has(last);
}

function arrayTokens(ctx, call, fn) {
  const { m, raw, S } = ctx;
  if (!fn.arrays) {
    fn.arrays = new Map();
    const body = m.slice(fn.start, Math.min(fn.end, fn.start + 20000));
    const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]{0,60})?=\s*\[/g;
    let r;
    while ((r = re.exec(body)) !== null && fn.arrays.size < 40) {
      const open = fn.start + r.index + r[0].length - 1;
      const close = S.pairs[open];
      if (close > 0 && close - open < 500) fn.arrays.set(r[1], P.argvTokens(raw.slice(open, close + 1)));
    }
  }
  const out = [];
  const re = /(?<![\w$.'"`])([A-Za-z_$][\w$]*)(?![\w$(:'"`])/g;
  const args = m.slice(call.open, call.close + 1);
  let r;
  while ((r = re.exec(args)) !== null) if (fn.arrays.has(r[1])) out.push(...fn.arrays.get(r[1]));
  return out;
}

/** { verb, tokens } when the call's arguments name a state-changing command, else null. */
function commandOf(ctx, call, fn) {
  if (call.close < 0 || call.close - call.open > 3000) return null;
  const args = ctx.raw.slice(call.open, call.close + 1);
  let tokens = P.argvTokens(args);
  let verb = P.effectVerb(tokens);
  if (!verb && fn) { tokens = tokens.concat(arrayTokens(ctx, call, fn)); verb = P.effectVerb(tokens); }
  if (!verb) return { verb: null, tokens };
  const bin = (tokens[0] === 'sudo' ? tokens[1] : tokens[0]) || '';
  if (!verb.includes(' ') && tokens.length < 2 && !args.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '').replace(/[\s,[\]()]/g, '')) return { verb: null, tokens, bin };
  return { verb, tokens };
}

function handlerThrows(ctx, call) {
  const { m, S } = ctx;
  const stop = Math.min(m.length, call.close + 2000);
  const r = /\.catch\s*\(/.exec(m.slice(call.close + 1, stop));
  if (!r) return null;
  const open = call.close + 1 + r.index + r[0].length - 1;
  const h = m.slice(open + 1, S.pairs[open] > 0 ? S.pairs[open] : open + 300).trim();
  const id = /^([A-Za-z_$][\w$]*)$/.exec(h);
  if (id) { const fs = ctx.byName.get(id[1]); return !!(fs && fs.length === 1 && /\bthrow\b/.test(m.slice(fs[0].start, fs[0].end))); }
  return /\bthrow\b/.test(h);
}

/** The enclosing try/catch that catches this call, or null: { swallows, reports, after }. */
function enclosingCatch(ctx, call, fn) {
  const { m, S } = ctx;
  let op = S.encl[call.start];
  for (let d = 0; d < 30 && op >= 0 && op >= fn.start - 1; d += 1, op = S.encl[op]) {
    if (m[op] !== '{' || !/\btry\s*$/.test(m.slice(Math.max(0, op - 8), op)) || S.pairs[op] < 0) continue;
    const end = S.pairs[op];
    const c = /^\s*catch\s*(?:\([^)]*\))?\s*\{/.exec(m.slice(end + 1, end + 80));
    if (!c) continue;
    const co = end + c[0].length;
    const ce = S.pairs[co];
    if (ce < 0) return null;
    return catchVerdict(ctx, m.slice(co + 1, ce), co, ce, fn);
  }
  return null;
}

function catchVerdict(ctx, body, co, ce, fn) {
  let honest = /\bthrow\b|\breturn\b|process\.exitCode/.test(body);
  const after = ctx.m.slice(ce + 1, Math.min(fn.end, ce + 5000));
  const asg = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?![=>])/g;
  let r;
  while (!honest && (r = asg.exec(body)) !== null) honest = new RegExp(`(?<![\\w$.])${r[1].replace(/\$/g, '\\$')}(?![\\w$])`).test(after);
  const raw = ctx.raw.slice(co, ce);
  return { swallows: !honest, reports: stringsOf(ctx, raw).some((s) => FAIL_RE.test(s)), after: ce + 1 };
}

/** 'throws' (a failure reaches the caller), 'swallowed' (it would, but is caught and dropped) or 'none' (never throws). */
function throwsOnFailure(ctx, call, fn, awaited) {
  const { m, raw } = ctx;
  const c = call.callee; const last = c.split('.').pop();
  const args = call.tagged ? '' : raw.slice(call.open, call.close);
  const tail = m.slice(call.close + 1, call.close + 200);
  const helpers = ctx.byName.get(last);
  const local = helpers && helpers.length === 1 && /\bthrow\b|\breject\s*\(|reject\s*:\s*true/.test(m.slice(helpers[0].start, helpers[0].end));
  const base = execBase(last);
  const loud = !NO_THROW_RE.test(args) && !(call.tagged && (ctx.noThrowCfg || /^\s*\.(?:quiet\(\)\s*\.)?nothrow/.test(tail)));
  const prom = awaited && loud && (call.tagged || EXEC_BASES.has(base) || ctx.promisified.has(last));
  if (!(SYNC_THROWERS.has(c) || SYNC_THROWERS.has(last) || prom || local)) return 'none';
  const caught = handlerThrows(ctx, call);
  if (caught !== null) return caught ? 'throws' : 'swallowed';
  const t = enclosingCatch(ctx, call, fn);
  return t && t.swallows ? 'swallowed' : 'throws';
}

/** String literals on log/return lines of src (raw text) between lines; budgeted. */
function stringsOf(ctx, src) {
  ctx.budget.n -= src.length;
  if (ctx.budget.n < 0) return [];
  const out = [];
  for (const ln of src.split('\n')) {
    if (!LOG_LINE_RE.test(ln)) continue;
    const strs = ln.replace(/(^|[^:\w])\/\/.*$/, '$1').match(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g) || [];
    out.push(...strs);
  }
  return out;
}

const claimedIn = (ctx, src) => stringsOf(ctx, src).some((s) => PAST_RE.test(s) && !FAIL_RE.test(s));
const failureIn = (ctx, src) => stringsOf(ctx, src).some((s) => FAIL_RE.test(s));

function firstAfter(calls, off) {
  let lo = 0; let hi = calls.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (calls[mid].start > off) hi = mid; else lo = mid + 1; }
  return lo;
}

module.exports = {
  isRunner, commandOf, throwsOnFailure, enclosingCatch, stringsOf, claimedIn, failureIn, firstAfter, PRIMITIVES, FAIL_RE, NO_THROW_RE,
};
