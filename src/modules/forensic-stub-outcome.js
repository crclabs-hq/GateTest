'use strict';
/**
 * Two forensicStub rules for code that reports an outcome it never checked
 * (issue 21430, items 3 and 4). Both run on the MASKED text (strings and
 * comments blanked, offsets kept) so prose cannot fire them; the raw text is
 * read only for argv strings and the words of a log line. Text-structural, no
 * parser, so TypeScript files are scanned like JavaScript.
 *
 *   command-result-discarded     A runner call (execFile, spawn, execa, $``, a
 *     same-file wrapper, run/exec/sh ...) whose arguments name a state-changing
 *     command (systemctl stop, kill, rm, docker rm ...) has its result thrown
 *     away, in a function whose contract claims the outcome (name starts with
 *     stop / kill / remove ..., or a later log/return says "stopped") OR whose
 *     same-file caller claims it (reported at the helper's call).
 *   success-before-deferred-effect  F's only effect runs inside a timer or an
 *     un-awaited chain, F returns first, and a same-file caller states the
 *     outcome in the past tense (or deletes what it depends on) before any
 *     other await.
 * Not covered (by design): names like serviceStop/handleStop/doStop, a
 * `runShell` wrapper imported from elsewhere, argv from an enum, code outside
 * any function, arrow expression bodies. Not checked, counted once per file in
 * the module summary: unbalanced brackets or more work than the budget (200
 * units per character, so a file under the 1 MB ceiling is always read in full); a runner imported from another file is judged
 * by its argv only (the message says so); effects reached through another
 * function's call are not followed.
 */

const { nameWords } = require('../core/guarded-catch');
const P = require('./forensic-stub-outcome-parse');
const C = require('./forensic-stub-outcome-calls');

const NAME_VERBS = new Set(['stop', 'kill', 'remove', 'delete', 'drain', 'terminate', 'shutdown', 'destroy']);
const DEFERRERS = new Set(['setTimeout', 'setImmediate', 'queueMicrotask', 'setInterval', 'nextTick']);
const EFFECT_RE = /\b(?:process\.kill|[\w$]+\.kill|(?:server|srv)\.close|fs\.(?:promises\.)?rm\w*|rmSync|rmdirSync|unlink(?:Sync)?)\s*\(/g;
const FOLLOW_RM_RE = /\b(?:rmSync|rmdirSync|rmdir|rm|unlink|unlinkSync)\s*\(/;
const MARK_RE = /\bbest[- ]effort\b/i;
const QUICK_RE = /systemctl|\bkill|pkill|docker|kubectl|\brm\b|umount|launchctl|pm2|setTimeout|setImmediate|queueMicrotask|setInterval|nextTick|\.then\(|\.close\(|unlink|rmSync|rmdir/;
const EXIT_CB_RE = /\.(?:on|once|addListener)\s*\(\s*["'](?:exit|close|end|finish)["']/g;
const FS_CHECK_RE = /\b(?:existsSync|statSync|lstatSync|accessSync|access|stat|lstat|exists)\s*\(/g;

function buildCtx(raw, m, stats) {
  const S = P.buildStructure(m);
  const tokens = P.scanTokens(raw, m, S);
  const fns = P.extractFunctions(m, S, tokens);
  const byName = new Map();
  for (const f of fns) if (f.name) { if (!byName.has(f.name)) byName.set(f.name, []); byName.get(f.name).push(f); }
  const byCallee = new Map();
  for (const c of tokens.calls) { if (!byCallee.has(c.callee)) byCallee.set(c.callee, []); byCallee.get(c.callee).push(c); }
  assignInnermost(fns, tokens.calls);
  const promisified = new Set();
  const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:util\.)?promisify\s*\(/g;
  for (let r = re.exec(m); r; r = re.exec(m)) promisified.add(r[1]);
  const wrappers = new Set();
  for (const c of tokens.calls) {
    if (!C.PRIMITIVES.has(c.callee)) continue;
    const w = wrapperOf(c.fn);
    if (w) wrappers.add(w.name);
  }
  return { raw, m, S, calls: tokens.calls, fns, byName, byCallee, promisified, wrappers, noThrowCfg: C.NO_THROW_RE.test(m), budget: { n: raw.length <= 1.1e6 ? 200 * raw.length + 1e6 : 2e7 }, stats, flagged: S.unmatched };
}

/**
 * The innermost function around every call, in one sweep over calls and functions in source order
 * (both are sorted by start). Walking parents per call cost depth x calls on a deep nest.
 */
function assignInnermost(fns, calls) {
  const stack = [];
  let j = 0;
  for (const c of calls) {
    for (; j < fns.length && fns[j].start <= c.start; j += 1) {
      while (stack.length && stack[stack.length - 1].end <= fns[j].start) stack.pop();
      stack.push(fns[j]);
    }
    while (stack.length && stack[stack.length - 1].end <= c.start) stack.pop();
    c.fn = stack.length ? stack[stack.length - 1] : null;
  }
}

/** The nearest named function under 1200 characters at or above f, memoised on each function so a nest is walked once. */
function wrapperOf(f) {
  if (!f) return null;
  if (f.wrapper === undefined) f.wrapper = f.name && f.end - f.start < 1200 ? f : wrapperOf(f.parent);
  return f.wrapper;
}

/** isRunner and commandOf for one call, each evaluated once per call however many functions enclose it. */
function runnerOf(ctx, c) {
  if (c.runner === undefined) c.runner = c.close >= 0 && C.isRunner(ctx, c);
  return c.runner;
}
function commandFor(ctx, c) {
  if (c.cmd === undefined) c.cmd = c.fn ? C.commandOf(ctx, c, c.fn) : null;
  return c.cmd;
}

/** Is the value of the runner call thrown away (an expression statement, or an assignment never read)? */
/** Read-back candidates, indexed once per file: runner calls that read state, and fs existence checks. */
function readIndex(ctx) {
  if (ctx.readIdx) return ctx.readIdx;
  const idx = { verbs: [], empty: new Map(), fs: [] };
  for (const c of ctx.calls) {
    if (!runnerOf(ctx, c)) continue;
    const t = P.argvTokens(ctx.raw.slice(c.open, Math.min(c.close, c.open + 3000) + 1));
    if (P.effectVerb(t) !== null) continue;
    if (P.isReadVerb(t)) idx.verbs.push(c);
    else if (t.length === 0) { if (!idx.empty.has(c.callee)) idx.empty.set(c.callee, []); idx.empty.get(c.callee).push(c); }
  }
  FS_CHECK_RE.lastIndex = 0;
  for (let r = FS_CHECK_RE.exec(ctx.m); r; r = FS_CHECK_RE.exec(ctx.m)) idx.fs.push({ start: r.index, close: -1 });
  ctx.readIdx = idx;
  return idx;
}

function readsBack(ctx, call, fn) {
  const idx = readIndex(ctx);
  const lim = Math.min(fn.end, call.close + 20000);
  for (const list of [idx.verbs, idx.empty.get(call.callee) || [], idx.fs]) {
    for (let i = C.firstAfter(list, call.close); i < list.length && list[i].start < lim; i += 1) {
      ctx.budget.n -= 8;
      if (!P.isDiscarded(ctx, list[i], fn)) return true;
    }
  }
  return false;
}

function describeFn(fn) { return fn.name ? `\`${fn.name}\`` : 'an anonymous function'; }

function runnerNote(ctx, call) {
  const last = call.callee.split('.').pop();
  const known = C.PRIMITIVES.has(call.callee) || C.PRIMITIVES.has(last) || ctx.byName.has(last) || ctx.wrappers.has(last) || call.tagged;
  return known ? '' : ` Its runner \`${call.callee}\` is not defined in this file: if it throws on failure this is safe.`;
}

/** Does function f read its first parameter (the error of a Node-style callback)? */
function readsFirstParam(ctx, f) {
  const { m, S } = ctx;
  if (f.po === undefined) return false;
  const head = m[f.po] === '(' ? m.slice(f.po + 1, S.pairs[f.po]) : m.slice(f.po, f.po + 60);
  const first = /^\s*([A-Za-z_$][\w$]*)/.exec(head);
  const body = m.slice(f.start, f.end);
  return !!first && new RegExp(`(?<![\\w$.])${first[1].replace(/\$/g, '\\$')}(?![\\w$])`).test(body);
}

const CALLBACK_RUNNERS = new Set(['exec', 'execFile']);
const OPTIONS_NAME_RE = /^(?:opts?|options|config|cfg|env|settings|undefined|null)$/i;
/**
 * `exec(cmd, cb)` / `execFile(bin, args, done)`: the last argument is a callback passed by name, so the
 * result goes to it. A same-file function must read its error argument; an options-shaped name, or a
 * name bound to an object literal in the function, is not a callback.
 */
function callbackByName(ctx, call, fn) {
  if (call.tagged || !CALLBACK_RUNNERS.has(call.callee.split('.').pop()) || call.close - call.open > 3000) return false;
  const { m, S } = ctx;
  let last = call.open + 1;
  for (let i = call.open + 1; i < call.close; i += 1) {
    const ch = m[i];
    if ((ch === '(' || ch === '[' || ch === '{') && S.pairs[i] > i) i = S.pairs[i];
    else if (ch === ',') last = i + 1;
  }
  const id = /^\s*([A-Za-z_$][\w$]*)\s*$/.exec(m.slice(last, call.close));
  if (last === call.open + 1 || !id || OPTIONS_NAME_RE.test(id[1])) return false;
  const named = ctx.byName.get(id[1]);
  if (named) return named.length === 1 && named[0] !== fn && readsFirstParam(ctx, named[0]);
  const esc = id[1].replace(/\$/g, '\\$');
  return !new RegExp(`(?:const|let|var)\\s+${esc}\\s*(?::[^=;]{0,60})?=\\s*\\{`).test(m.slice(fn.start, Math.min(fn.end, fn.start + 20000)));
}

/** A callback passed to the runner that tests its error argument, or reads the exit code of a close/exit handler, checks the result. */
function callbackChecks(ctx, call, fn) {
  const { m, raw, S } = ctx;
  if (callbackByName(ctx, call, fn)) return true;
  for (let i = C.firstAfter(ctx.fns, call.open); i < ctx.fns.length && ctx.fns[i].start < call.close; i += 1) {
    const f = ctx.fns[i];
    if (f.parent !== fn || f.po === undefined || S.encl[f.po] !== call.open) continue; // a direct argument only
    const head = m[f.po] === '(' ? m.slice(f.po + 1, S.pairs[f.po]) : m.slice(f.po, f.po + 60);
    const first = /^\s*([A-Za-z_$][\w$]*)/.exec(head);
    const body = m.slice(f.start, f.end);
    if (first && new RegExp(`(?<![\\w$.])${first[1].replace(/\$/g, '\\$')}(?![\\w$])`).test(body)) return true;
    const cl = /\.on\(\s*["'](?:close|exit)["']\s*,\s*\(?\s*([A-Za-z_$][\w$]*)/.exec(raw.slice(f.start, f.end));
    if (cl && (body.match(new RegExp(`(?<![\\w$.])${cl[1].replace(/\$/g, '\\$')}(?![\\w$])`, 'g')) || []).length >= 1 && raw.slice(f.start, f.end).split(cl[1]).length > 2) return true;
  }
  return false;
}

/** Decide one discarded command call: { fire, candidate }. */
function judge(ctx, call, fn) {
  const { m, raw } = ctx;
  if (callbackChecks(ctx, call, fn)) return {};
  const pa = P.promiseAllOf(ctx, call.start);
  const awaited = /\bawait\s+$/.test(m.slice(Math.max(0, call.start - 8), call.start)) || (!!pa && /\bawait\s+$/.test(m.slice(Math.max(0, pa.start - 8), pa.start)));
  let status = C.throwsOnFailure(ctx, call, fn, awaited);
  if (pa && pa.kind === 'allSettled' && status === 'throws') status = 'swallowed';
  if (status === 'throws' || readsBack(ctx, call, fn)) return {};
  const caught = status === 'swallowed' ? C.enclosingCatch(ctx, call, fn) : null;
  const from = caught ? caught.after : call.close;
  const to = Math.min(fn.end, from + 20000);
  const textClaim = C.claimedIn(ctx, from, to);
  const failsLater = /\bthrow\b/.test(m.slice(call.close, to)) || C.failureIn(ctx, from, to) || !!(caught && caught.reports);
  const nameClaim = !!fn.name && NAME_VERBS.has(nameWords(fn.name)[0]);
  const [ls, le] = P.lineBounds(raw, call.start);
  const best = MARK_RE.test(raw.slice(ls, le)) || (!!fn.name && /best.?effort/i.test(fn.name));
  if (best && !textClaim) return {};
  if (textClaim || (nameClaim && !failsLater)) return { fire: true };
  return { candidate: true };
}

function exitCallbackRanges(ctx, from, to) {
  const src = ctx.raw.slice(from, to);
  const out = [];
  EXIT_CB_RE.lastIndex = 0;
  for (let r = EXIT_CB_RE.exec(src); r; r = EXIT_CB_RE.exec(src)) {
    const open = from + r.index + r[0].indexOf('(');
    if (ctx.S.pairs[open] > open) out.push([open, ctx.S.pairs[open]]);
  }
  return out;
}

/** Calls to the same-file function f: free `name(` (or `this.name(` for a method), never its own declaration. */
function callSites(ctx, f) {
  const key = f.kind === 'method' ? `this.${f.name}` : f.name;
  const out = [];
  for (const c of ctx.byCallee.get(key) || []) {
    if (c.close < 0 || (c.start >= f.start && c.start < f.end)) continue;
    if (/^\s*(?::[^;{]{0,100})?\{/.test(ctx.m.slice(c.close + 1, c.close + 120))) continue;
    if (/\bfunction\s*\*?\s*$/.test(ctx.m.slice(Math.max(0, c.start - 14), c.start))) continue;
    out.push(c);
  }
  return out.length > 200 ? out.slice(0, 200) : out;
}

function callerClaim(ctx, site, f, verb = '') {
  const { m, S } = ctx;
  const g = site.fn;
  if (!g) return null;
  const op = S.encl[site.start];
  const blockEnd = op >= 0 && m[op] === '{' && S.pairs[op] > 0 ? S.pairs[op] : g.end;
  const from = P.stmtEnd(m, S, site.start, blockEnd);
  const cap = Math.min(blockEnd, from + 5000);
  const aw = /\bawait\b/.exec(m.slice(from, cap));
  const to = aw ? from + aw.index : cap;
  if (to <= from) return null;
  if (C.claimedIn(ctx, from, to, exitCallbackRanges(ctx, from, to))) return { why: 'says the outcome in the past tense', line: site.start };
  if ((NAME_VERBS.has(nameWords(f.name)[0]) || /\b(?:stop|kill|disable)\b|^(?:kill|pkill)$/.test(verb)) && FOLLOW_RM_RE.test(m.slice(from, to))) return { why: 'deletes what the process depends on', line: site.start };
  return null;
}

function lineNo(ctx, off) {
  let n = 1;
  for (let i = ctx.raw.indexOf('\n'); i >= 0 && i < off; i = ctx.raw.indexOf('\n', i + 1)) n += 1;
  return n;
}

function scanDiscarded(ctx, out) {
  const cands = [];
  for (const call of ctx.calls) {
    if (ctx.budget.n < 0) break;
    if (!runnerOf(ctx, call)) continue;
    const fn = call.fn;
    const cmd = fn && commandFor(ctx, call);
    if (!cmd || !cmd.verb || !P.isDiscarded(ctx, call, fn)) continue;
    const v = judge(ctx, call, fn);
    if (v.fire) out.push(hitA(ctx, call, fn, cmd.verb, null));
    else if (v.candidate && fn.name && (ctx.byName.get(fn.name) || []).length === 1) cands.push({ call, fn, verb: cmd.verb });
  }
  return cands;
}

function hitA(ctx, call, fn, verb, caller) {
  const who = caller ? `${describeFn(fn)}, whose caller (line ${lineNo(ctx, caller.line)}) ${caller.why}` : `${describeFn(fn)} that reports the outcome`;
  return {
    rule: 'command-result-discarded', severity: 'warning', offset: call.start,
    message: `\`${verb}\` runs and its result is thrown away in ${who}; a failed or ignored command is reported as done.${runnerNote(ctx, call)}`,
    fix: 'Read the exit status (or read the state back, e.g. `systemctl is-active`) and report the real outcome, or return the result to the caller.',
  };
}

function scanCallerClaims(ctx, cands, out) {
  for (const { call, fn, verb } of cands) {
    if (/\breturn\s+[^;\s}]/.test(ctx.m.slice(fn.start, Math.min(fn.end, fn.start + 5000)))) continue;
    for (const site of callSites(ctx, fn)) {
      const why = callerClaim(ctx, site, fn, verb);
      if (why) { out.push(hitA(ctx, call, fn, verb, why)); break; }
    }
  }
}

function chainUnawaited(m, at) {
  let [ls] = P.lineBounds(m, at);
  for (let i = 0; i < 20 && ls > 0 && /^\s*\./.test(m.slice(ls, at)); i += 1) [ls] = P.lineBounds(m, ls - 1);
  const head = m.slice(ls, at);
  return !/\b(?:return|await)\b|=(?!=)|=>|\(\s*$/.test(head.slice(0, 60)) && !/^\s*\)/.test(head);
}

/**
 * Index for the deferred-effect rule, built once per file in source order. Per function the rule
 * then asks only range questions (binary searches and a range minimum), so a nest of D functions
 * around K calls costs D log K, not D x K (review of 61169366: 29 s on a 792 KB nest).
 *   regs     deferrer calls (a timer, or an un-awaited then/catch/finally), sorted by start
 *   runEff   starts of runner calls that name a state-changing command
 *   reEff    offsets of EFFECT_RE matches (process.kill, server.close, fs.rm ...)
 *   each effect carries `inside`: the start of the innermost deferrer region around it (-1 for none)
 *   promises `return|await new Promise(` calls, `wraps` when a deferrer region sits inside the call
 */
function deferredIndex(ctx) {
  if (ctx.defIdx) return ctx.defIdx;
  const regs = []; const runEff = []; const promises = [];
  for (const c of ctx.calls) {
    ctx.budget.n -= 1;
    if (c.close < 0) continue;
    const last = c.callee.split('.').pop();
    if (DEFERRERS.has(last) || (/^(?:then|catch|finally)$/.test(last) && chainUnawaited(ctx.m, c.start))) regs.push(c);
    if (runnerOf(ctx, c)) { const cmd = commandFor(ctx, c); if (cmd && cmd.verb) runEff.push(c.start); }
    if (c.callee === 'Promise' && /\bnew\s+$/.test(ctx.m.slice(Math.max(0, c.start - 6), c.start))) {
      const [ls] = P.lineBounds(ctx.m, c.start);
      if (/\b(?:return|await)\s+new\s+$/.test(ctx.m.slice(ls, c.start))) promises.push(c);
    }
  }
  const reEff = [];
  EFFECT_RE.lastIndex = 0;
  for (let r = EFFECT_RE.exec(ctx.m); r; r = EFFECT_RE.exec(ctx.m)) { ctx.budget.n -= 1; reEff.push(r.index); }
  const regOpens = regs.map((g) => g.open);
  for (const p of promises) {
    const i = lowerBound(regOpens, p.open + 1);
    p.wraps = i < regs.length && regs[i].open < p.close;
  }
  const promiseStarts = promises.map((p) => p.start);
  const promiseWraps = new Int32Array(promises.length + 1);
  promises.forEach((p, i) => { promiseWraps[i + 1] = promiseWraps[i] + (p.wraps ? 1 : 0); });
  ctx.defIdx = {
    regStarts: regs.map((g) => g.start), runEff, reEff,
    cmdInside: rangeMin(insideOf(regs, runEff)), apiInside: rangeMin(insideOf(regs, reEff)), promiseStarts, promiseWraps,
  };
  return ctx.defIdx;
}

/** For sorted offsets, the start of the innermost deferrer region strictly around each (-1 for none): one sweep with a stack. */
function insideOf(regs, offsets) {
  const out = new Array(offsets.length);
  const stack = [];
  let j = 0;
  offsets.forEach((o, k) => {
    for (; j < regs.length && regs[j].open < o; j += 1) {
      while (stack.length && stack[stack.length - 1].close <= regs[j].open) stack.pop();
      stack.push(regs[j]);
    }
    while (stack.length && stack[stack.length - 1].close <= o) stack.pop();
    out[k] = stack.length ? stack[stack.length - 1].start : -1;
  });
  return out;
}

/** Sparse table: min over [a, b) in O(1) after an n log n build. */
function rangeMin(values) {
  const levels = [Int32Array.from(values)];
  for (let w = 1; 2 * w <= values.length; w *= 2) {
    const prev = levels[levels.length - 1];
    const next = new Int32Array(prev.length - w);
    for (let i = 0; i < next.length; i += 1) next[i] = Math.min(prev[i], prev[i + w]);
    levels.push(next);
  }
  return (a, b) => {
    if (b <= a) return Infinity;
    const k = 31 - Math.clz32(b - a);
    return Math.min(levels[k][a], levels[k][b - (1 << k)]);
  };
}

function lowerBound(sorted, v) {
  let lo = 0; let hi = sorted.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] < v) lo = mid + 1; else hi = mid; }
  return lo;
}

/** F's every effect sits inside a deferrer region that starts in F, and F does not return a promise of it. */
function deferredOnly(ctx, f) {
  const d = deferredIndex(ctx);
  const regs = lowerBound(d.regStarts, f.end) - lowerBound(d.regStarts, f.start);
  if (regs === 0 || regs > 500) return false;
  const ra = lowerBound(d.runEff, f.start); const rb = lowerBound(d.runEff, f.end);
  const ea = lowerBound(d.reEff, f.start); const eb = lowerBound(d.reEff, Math.min(f.end, f.start + 20000));
  const effects = (rb - ra) + (eb - ea);
  if (effects === 0 || effects > 1000) return false;
  if (Math.min(d.cmdInside(ra, rb), d.apiInside(ea, eb)) < f.start) return false;
  const pa = lowerBound(d.promiseStarts, f.start); const pb = lowerBound(d.promiseStarts, f.end);
  return d.promiseWraps[pb] - d.promiseWraps[pa] === 0;
}

function scanDeferred(ctx, out) {
  for (const f of ctx.fns) {
    if (!f.name || f.expr || ctx.byName.get(f.name).length !== 1 || ctx.budget.n < 0) continue;
    const sites = callSites(ctx, f);
    if (sites.length === 0 || !deferredOnly(ctx, f)) continue;
    for (const site of sites) {
      const why = callerClaim(ctx, site, f);
      if (why) out.push({
        rule: 'success-before-deferred-effect', severity: 'warning', offset: site.start,
        message: `\`${f.name}\` only schedules its effect (a timer or an unawaited chain) and returns; this caller ${why.why} before it has happened.`,
        fix: 'Return a promise that resolves after the effect (and await it), or verify the state, or word the log as scheduled.',
      });
    }
  }
}

/** Entry point: hits for one production file; `stats.notChecked` counts files the rules could not fully read. */
function scanOutcome(content, masked, stats = { notChecked: 0 }) {
  if (!QUICK_RE.test(content)) return [];
  const ctx = buildCtx(content, masked, stats);
  const out = [];
  scanCallerClaims(ctx, scanDiscarded(ctx, out), out);
  scanDeferred(ctx, out);
  if (ctx.budget.n < 0 || ctx.flagged) stats.notChecked += 1;
  return out;
}

module.exports = { scanOutcome };
