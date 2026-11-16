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
const DB_RECEIVERS = new Set(['conn', 'db', 'client', 'pool', 'tx', 'trx', 'knex', 'sql', 'cursor', 'stmt', 'redis']);
const REGEX_RECEIVERS = new Set(['re', 'regex', 'rx', 'pattern']);
const SUBPROCESS_NS = new Set(['child_process', 'cp', 'execa', 'shell', 'sh', '$', 'Bun', 'Deno', 'this']);
const DB_VERBS = new Set(['exec', 'run', 'execute', 'query']);
const EXIT_CALLS = new Set(['process.exit', 'process.abort', 'Deno.exit', 'Bun.exit', 'assert.fail', 'expect.fail']);
// Only a BARE identifier call with no same-file definition: an imported helper cannot be read, so it is trusted to stop the run.
const NEVER_RETURNS = new Set(['fail', 'die', 'fatal', 'bail', 'panic', 'exitWithError']);
// Binaries that cannot be a SQL statement or a regex subject: a db-named receiver running them is a remote shell.
const REMOTE_BINS = new Set(['systemctl', 'docker', 'kubectl', 'pm2', 'launchctl', 'pkill', 'umount', 'service', 'supervisorctl']);
const NO_THROW_RE = /\.nothrow\b|\bnothrow\s*[:(]|\breject\s*:\s*false/;

function execBase(last) {
  const w = nameWords(last);
  while (w.length > 1 && SUFFIX.has(w[w.length - 1])) w.pop();
  return w.join(' ');
}

/** First whitespace-separated token of the first string argument ('' when the call has none). */
function firstToken(ctx, call) {
  const r = /(["'`])\s*([^\s"'`]*)/.exec(ctx.raw.slice(call.open, call.open + 120));
  return r ? r[2].split('/').pop() : '';
}

/** The receiver identifier of a member call (`conn` of `a.conn.run`), or null for a plain call. */
function receiverOf(callee) {
  const segs = callee.split('.');
  return segs.length > 1 ? segs[segs.length - 2] : null;
}

function isRunner(ctx, call) {
  if (call.tagged) return true;
  const c = call.callee; const last = c.split('.').pop();
  const recv = receiverOf(c);
  if (recv && REGEX_RECEIVERS.has(recv)) return false;
  if (recv && DB_RECEIVERS.has(recv)) return DB_VERBS.has(last) && REMOTE_BINS.has(firstToken(ctx, call));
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
  const recv = receiverOf(call.callee);
  if (recv && !SUBPROCESS_NS.has(recv) && DB_VERBS.has(call.callee.split('.').pop()) && !REMOTE_BINS.has(firstToken(ctx, call)) && !args.includes('[') && !tokens.slice(1).some((t) => /^-|[\\/]/.test(t))) return { verb: null, tokens };
  const bin = (tokens[0] === 'sudo' ? tokens[1] : tokens[0]) || '';
  if (!verb.includes(' ') && tokens.length < 2 && !args.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '').replace(/[\s,[\]()]/g, '')) return { verb: null, tokens, bin };
  return { verb, tokens };
}

/** Is the statement at `pos` run unconditionally within its block (nothing like `if (...)` before it)? */
function unconditional(m, pos) {
  const head = m.slice(Math.max(0, pos - 200), pos);
  const prefix = head.slice(Math.max(head.lastIndexOf(';'), head.lastIndexOf('{'), head.lastIndexOf('}')) + 1);
  return /^\s*(?:(?:await|return)\s+)?$/.test(prefix);
}

/** Top-level, unconditional statements of the function f end in a throw or an exit call (one level). */
function fnEndsRun(ctx, f) {
  const { m, S } = ctx;
  if (f.expr) return false;
  const level = f.start - 1;
  for (let i = C0(ctx.calls, f.start); i < ctx.calls.length && ctx.calls[i].start < f.end; i += 1) {
    const k = ctx.calls[i];
    if (S.encl[k.start] === level && unconditional(m, k.start) && EXIT_CALLS.has(k.callee)) return true;
  }
  const t = /\bthrow\b/g;
  const body = m.slice(f.start, f.end);
  for (let r = t.exec(body); r; r = t.exec(body)) if (S.encl[f.start + r.index] === level && unconditional(m, f.start + r.index)) return true;
  return false;
}

/** Does this call never return? An explicit exit; a bare unreadable fail/die/fatal/...; a bare or `this.` call to a
 *  same-file function judged by its body. Any other member call (logger.fatal, t.fail, controller.abort) returns. */
function neverReturns(ctx, call) {
  const c = call.callee; const last = c.split('.').pop();
  if (EXIT_CALLS.has(c) || (last === 'kill' && /^\(\s*process\.pid/.test(ctx.m.slice(call.open, call.open + 20)))) return true;
  const member = c.includes('.');
  if (member && !(c.startsWith('this.') && c.split('.').length === 2)) return false;
  const defs = ctx.byName.get(last);
  if (!defs) return !member && NEVER_RETURNS.has(last);
  return defs.length === 1 && (!member || defs[0].kind === 'method') && fnEndsRun(ctx, defs[0]);
}

/** The catch block (offsets co..ce) ends the run unconditionally: an exit, or a call that never returns. */
function catchEndsRun(ctx, co, ce) {
  for (let i = C0(ctx.calls, co); i < ctx.calls.length && ctx.calls[i].start < ce; i += 1) {
    const k = ctx.calls[i];
    if (ctx.S.encl[k.start] === co && unconditional(ctx.m, k.start) && neverReturns(ctx, k)) return true;
  }
  return false;
}

/** Does the `.catch(handler)` on this call's chain stop the run? null when there is no .catch. */
function handlerThrows(ctx, call) {
  const { m, S } = ctx;
  const stop = Math.min(m.length, call.close + 2000);
  const r = /\.catch\s*\(/.exec(m.slice(call.close + 1, stop));
  if (!r) return null;
  const open = call.close + 1 + r.index + r[0].length - 1;
  const close = S.pairs[open] > 0 ? S.pairs[open] : open + 300;
  const h = m.slice(open + 1, close).trim();
  if (/^[A-Za-z_$][\w$.]*$/.test(h)) return neverReturns(ctx, { callee: h, open: 0 }) || (!h.includes('.') && !!ctx.byName.get(h) && ctx.byName.get(h).length === 1 && /\bthrow\b/.test(m.slice(ctx.byName.get(h)[0].start, ctx.byName.get(h)[0].end)));
  let f = null;
  for (let i = firstAfter(ctx.fns, open); i < ctx.fns.length && ctx.fns[i].start < close; i += 1) if (ctx.fns[i].po > open && !f) f = ctx.fns[i];
  if (!f) return false;
  if (f.expr) { const k = ctx.calls[C0(ctx.calls, f.start)]; return !!k && k.start === f.start && neverReturns(ctx, k); }
  return /\bthrow\b/.test(m.slice(f.start, f.end)) || catchEndsRun(ctx, f.start - 1, f.end);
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
  let honest = /\bthrow\b|\breturn\b|process\.exitCode/.test(body) || catchEndsRun(ctx, co, ce);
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
  for (const ln of src.split(/\r?\n/)) {
    if (!LOG_LINE_RE.test(ln)) continue;
    const strs = ln.replace(/(^|[^:\w])\/\/.*$/, '$1').match(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g) || [];
    out.push(...strs);
  }
  return out;
}

/** Every string on a log/return line of the file, with its offset: built once, so a claim lookup costs its window, not the file. */
function logIndex(ctx) {
  if (ctx.logIdx) return ctx.logIdx;
  const out = [];
  ctx.budget.n -= ctx.raw.length;
  for (let ls = 0; ls < ctx.raw.length;) {
    let le = ctx.raw.indexOf('\n', ls);
    if (le < 0) le = ctx.raw.length;
    const ln = ctx.raw.slice(ls, le);
    if (LOG_LINE_RE.test(ln)) {
      const re = /(["'`])(?:\\.|(?!\1)[^\\])*\1/g;
      const cut = ln.search(/(^|[^:\w])\/\//);
      for (let r = re.exec(ln); r; r = re.exec(ln)) if (cut < 0 || r.index < cut) out.push({ at: ls + r.index, s: r[0] });
    }
    ls = le + 1;
  }
  ctx.logIdx = out;
  return out;
}

function stringsBetween(ctx, from, to, skip = []) {
  const idx = logIndex(ctx);
  let lo = 0; let hi = idx.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (idx[mid].at < from) lo = mid + 1; else hi = mid; }
  const out = [];
  for (let i = lo; i < idx.length && idx[i].at < to; i += 1) if (!skip.some(([a, b]) => idx[i].at >= a && idx[i].at <= b)) out.push(idx[i].s);
  return out;
}

const claimedIn = (ctx, from, to, skip) => stringsBetween(ctx, from, to, skip).some((s) => PAST_RE.test(s) && !FAIL_RE.test(s));
const failureIn = (ctx, from, to) => stringsBetween(ctx, from, to).some((s) => FAIL_RE.test(s));

function firstAfter(calls, off) {
  let lo = 0; let hi = calls.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (calls[mid].start > off) hi = mid; else lo = mid + 1; }
  return lo;
}

const C0 = (calls, off) => firstAfter(calls, off - 1);

module.exports = {
  neverReturns, isRunner, commandOf, throwsOnFailure, enclosingCatch, stringsOf, claimedIn, failureIn, firstAfter, PRIMITIVES, FAIL_RE, NO_THROW_RE,
};
