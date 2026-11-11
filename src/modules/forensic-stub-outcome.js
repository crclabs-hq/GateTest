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
 * Not checked, counted in the module summary: a file with unbalanced brackets
 * or more work than the budget; a runner imported from another file is judged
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
  const promisified = new Set();
  const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:util\.)?promisify\s*\(/g;
  for (let r = re.exec(m); r; r = re.exec(m)) promisified.add(r[1]);
  const wrappers = new Set();
  for (const c of tokens.calls) {
    if (!C.PRIMITIVES.has(c.callee)) continue;
    for (let f = P.innermost(fns, c.start); f; f = f.parent) if (f.name && f.end - f.start < 1200) { wrappers.add(f.name); break; }
  }
  if (S.unmatched) stats.notChecked += 1;
  return { raw, m, S, calls: tokens.calls, fns, byName, byCallee, promisified, wrappers, noThrowCfg: C.NO_THROW_RE.test(m), budget: { n: 4e6 }, stats };
}

/** Is the value of the runner call thrown away (an expression statement, or an assignment never read)? */
function isDiscarded(ctx, call, fn) {
  const { m, S } = ctx;
  const start = call.start;
  const op = S.encl[start];
  if (fn.expr || op < 0 || m[op] !== '{') return false;
  const [ls] = P.lineBounds(m, start);
  let prefix = m.slice(Math.max(ls, op + 1), start);
  prefix = prefix.slice(Math.max(prefix.lastIndexOf(';'), prefix.lastIndexOf('}')) + 1);
  if (call.close > 0 && /^\s*\??\.(?!catch\b|then\b|finally\b|nothrow\b|quiet\b|timeout\b|verbose\b|cwd\b|env\b)[A-Za-z_$]/.test(m.slice(call.close + 1, call.close + 40))) return false;
  if (/^\s*(?:(?:await|void)\s+)*$/.test(prefix)) {
    const before = ls > op + 1 ? m.slice(Math.max(op + 1, ls - 120), ls).trimEnd() : '';
    return !/(?:=|\(|,|\?|:|&&|\|\||=>|\breturn|\bawait)$/.test(before);
  }
  const asg = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)[^=;]*=\s*(?:await\s+)?$/.exec(prefix);
  if (!asg) return false;
  ctx.budget.n -= 20000;
  return !new RegExp(`(?<![\\w$.])${asg[1].replace(/\$/g, '\\$')}(?![\\w$])`).test(m.slice(start + 1, Math.min(fn.end, start + 20000)));
}

function readsBack(ctx, call, fn) {
  const { m, raw, calls } = ctx;
  const lim = Math.min(fn.end, call.close + 20000);
  for (let i = C.firstAfter(calls, call.close); i < calls.length && calls[i].start < lim; i += 1) {
    ctx.budget.n -= 8;
    const c = calls[i];
    if (c.close < 0 || !C.isRunner(ctx, c)) continue;
    const t = P.argvTokens(raw.slice(c.open, Math.min(c.close, c.open + 3000) + 1));
    const readish = (P.isReadVerb(t) || (t.length === 0 && c.callee === call.callee)) && P.effectVerb(t) === null;
    if (readish && !isDiscarded(ctx, c, fn)) return true;
  }
  FS_CHECK_RE.lastIndex = 0;
  const body = m.slice(call.close, lim);
  for (let r = FS_CHECK_RE.exec(body); r; r = FS_CHECK_RE.exec(body)) if (!isDiscarded(ctx, { start: call.close + r.index }, fn)) return true;
  return false;
}

function describeFn(fn) { return fn.name ? `\`${fn.name}\`` : 'an anonymous function'; }

function runnerNote(ctx, call) {
  const last = call.callee.split('.').pop();
  const known = C.PRIMITIVES.has(call.callee) || C.PRIMITIVES.has(last) || ctx.byName.has(last) || ctx.wrappers.has(last) || call.tagged;
  return known ? '' : ` Its runner \`${call.callee}\` is not defined in this file: if it throws on failure this is safe.`;
}

/** Decide one discarded command call: { fire, candidate }. */
function judge(ctx, call, fn) {
  const { m, raw } = ctx;
  const awaited = /\bawait\s+$/.test(m.slice(Math.max(0, call.start - 8), call.start));
  const status = C.throwsOnFailure(ctx, call, fn, awaited);
  if (status === 'throws' || readsBack(ctx, call, fn)) return {};
  const caught = status === 'swallowed' ? C.enclosingCatch(ctx, call, fn) : null;
  const from = caught ? caught.after : call.close;
  const to = Math.min(fn.end, from + 20000);
  const after = raw.slice(from, to);
  const textClaim = C.claimedIn(ctx, after);
  const failsLater = /\bthrow\b/.test(m.slice(call.close, to)) || C.failureIn(ctx, after) || !!(caught && caught.reports);
  const nameClaim = !!fn.name && NAME_VERBS.has(nameWords(fn.name)[0]);
  const [ls, le] = P.lineBounds(raw, call.start);
  const best = MARK_RE.test(raw.slice(ls, le)) || (!!fn.name && /best.?effort/i.test(fn.name));
  if (best && !textClaim) return {};
  if (textClaim || (nameClaim && !failsLater)) return { fire: true };
  return { candidate: true };
}

function blankExitCallbacks(ctx, from, to) {
  let src = ctx.raw.slice(from, to);
  EXIT_CB_RE.lastIndex = 0;
  for (let r = EXIT_CB_RE.exec(src); r; r = EXIT_CB_RE.exec(src)) {
    const open = from + r.index + r[0].indexOf('(');
    const close = ctx.S.pairs[open];
    if (close > open && close <= to) src = src.slice(0, open - from) + ' '.repeat(close - open + 1) + src.slice(close - from + 1);
  }
  return src;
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
  const g = P.innermost(ctx.fns, site.start);
  if (!g) return null;
  const op = S.encl[site.start];
  const blockEnd = op >= 0 && m[op] === '{' && S.pairs[op] > 0 ? S.pairs[op] : g.end;
  const from = P.stmtEnd(m, S, site.start, blockEnd);
  const cap = Math.min(blockEnd, from + 5000);
  const aw = /\bawait\b/.exec(m.slice(from, cap));
  const to = aw ? from + aw.index : cap;
  if (to <= from) return null;
  if (C.claimedIn(ctx, blankExitCallbacks(ctx, from, to))) return { why: 'says the outcome in the past tense', line: site.start };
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
    if (ctx.budget.n < 0) { ctx.stats.notChecked += 1; break; }
    if (call.close < 0 || !C.isRunner(ctx, call)) continue;
    const fn = P.innermost(ctx.fns, call.start);
    const cmd = fn && C.commandOf(ctx, call, fn);
    if (!cmd || !cmd.verb || !isDiscarded(ctx, call, fn)) continue;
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

function deferredRegions(ctx, f) {
  const regs = [];
  for (let i = C.firstAfter(ctx.calls, f.start - 1); i < ctx.calls.length && ctx.calls[i].start < f.end && regs.length <= 500; i += 1) {
    const c = ctx.calls[i];
    const last = c.callee.split('.').pop();
    if (c.close < 0) continue;
    if (DEFERRERS.has(last) || (/^(?:then|catch|finally)$/.test(last) && chainUnawaited(ctx.m, c.start))) regs.push({ open: c.open, close: c.close });
  }
  return regs;
}

function effectOffsets(ctx, f) {
  const out = [];
  for (let i = C.firstAfter(ctx.calls, f.start - 1); i < ctx.calls.length && ctx.calls[i].start < f.end && out.length <= 1000; i += 1) {
    const c = ctx.calls[i];
    if (c.close < 0 || !C.isRunner(ctx, c)) continue;
    const cmd = C.commandOf(ctx, c, f);
    if (cmd && cmd.verb) out.push(c.start);
  }
  const body = ctx.m.slice(f.start, Math.min(f.end, f.start + 20000));
  EFFECT_RE.lastIndex = 0;
  for (let r = EFFECT_RE.exec(body); r && out.length <= 1000; r = EFFECT_RE.exec(body)) out.push(f.start + r.index);
  return out;
}

function returnsPromiseOfEffect(ctx, f, regs) {
  for (let i = C.firstAfter(ctx.calls, f.start - 1); i < ctx.calls.length && ctx.calls[i].start < f.end; i += 1) {
    const c = ctx.calls[i];
    if (c.callee !== 'Promise' || c.close < 0 || !/\bnew\s+$/.test(ctx.m.slice(Math.max(0, c.start - 6), c.start))) continue;
    const [ls] = P.lineBounds(ctx.m, c.start);
    if (/\b(?:return|await)\s+new\s+$/.test(ctx.m.slice(ls, c.start)) && regs.some((g) => g.open > c.open && g.close < c.close)) return true;
  }
  return false;
}

function deferredOnly(ctx, f) {
  const regs = deferredRegions(ctx, f);
  if (regs.length === 0 || regs.length > 500) return false;
  const effects = effectOffsets(ctx, f);
  if (effects.length === 0 || effects.length > 1000) return false;
  if (!effects.every((o) => regs.some((g) => o > g.open && o < g.close))) return false;
  return !returnsPromiseOfEffect(ctx, f, regs);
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
  if (ctx.budget.n < 0) stats.notChecked += 1;
  return out;
}

module.exports = { scanOutcome };
