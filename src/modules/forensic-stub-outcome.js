'use strict';
/**
 * Two forensicStub rules for code that reports an outcome it never checked
 * (issue 21430, items 3 and 4). Both run on the MASKED text (strings and
 * comments blanked, offsets kept) so prose cannot fire them; the raw text is
 * read only for argv strings and the words of a log line. Text-structural, no
 * parser, so TypeScript files are scanned like JavaScript.
 *
 *   command-result-discarded     A state-changing command (systemctl stop,
 *     kill, rm, docker rm ...) is run and its result thrown away inside a
 *     function whose contract claims the outcome (name starts with stop /
 *     kill / remove ..., or a later log/return says "stopped"). Quiet: the
 *     result is read or returned, the function reads state back, a sync call
 *     that throws, a best-effort cleanup that claims nothing.
 *   success-before-deferred-effect  F's only effect runs inside a timer or an
 *     un-awaited promise chain, F returns first, and a caller in the same file
 *     states the outcome in the past tense (or deletes what it depends on)
 *     before any other await. Quiet: F returns the promise that resolves after
 *     the effect, the caller speaks in the future tense, F has an immediate
 *     effect too (SIGTERM now, SIGKILL later).
 * Not checked: an imported helper is judged by its argv only; effects reached
 * through another function's call are not followed.
 */

const { nameWords } = require('../core/guarded-catch');
const { matchClose } = require('./forensic-stub-scan');
const P = require('./forensic-stub-outcome-parse');
const {
  lineBounds, extractFunctions, innermost, effectVerb, isReadVerb, findCommandCalls, stmtEnd, openerBefore, isDiscarded,
} = P;

const NAME_VERBS = new Set(['stop', 'kill', 'remove', 'delete', 'drain', 'terminate', 'shutdown', 'destroy']);
const PAST_WORDS = /\b(?:stopped|removed|deleted|killed|drained|terminated|closed)\b/i;
const NEGATED_PAST = /\b(?:not|never|un|n't|failed to be|could not be)\s+(?:stopped|removed|deleted|killed|drained|terminated|closed)\b/i;
const SYNC_THROWERS = new Set(['execFileSync', 'execSync']);
const DEFERRERS = new Set(['setTimeout', 'setImmediate', 'queueMicrotask']);
const EFFECT_RE = /\b(?:process\.kill|[\w$]+\.kill|(?:server|srv)\.close|fs\.(?:promises\.)?rm\w*|rmSync|rmdirSync|unlink(?:Sync)?)\s*\(/g;
const FOLLOW_RM_RE = /\b(?:rmSync|rmdirSync|rmdir|rm|unlink|unlinkSync)\s*\(/;
const LOG_LINE_RE = /\b(?:log|logger|console|append\w*|emit|info|warn|send|json|return|push)\b/;
const MARK_RE = /\bbest[- ]effort\b/i;

function handlerThrows(m, raw, tail, fnsByName) {
  const h = /\.catch\s*\(\s*([\s\S]*)/.exec(tail);
  if (!h) return null;
  const id = /^([A-Za-z_$][\w$]*)\s*\)/.exec(h[1]);
  if (id) { const f = fnsByName.get(id[1]); return !!(f && /\bthrow\b/.test(m.slice(f.start, f.end))); }
  return /\bthrow\b/.test(h[1]);
}

function trySwallows(m, call, fn) {
  const op = openerBefore(m, call.start, fn.start);
  if (!op || op.c !== '{' || !/\btry\s*$/.test(m.slice(Math.max(0, op.at - 8), op.at))) return false;
  const end = matchClose(m, op.at);
  const c = /^\s*catch\s*(?:\([^)]*\))?\s*\{/.exec(m.slice(end + 1, end + 80));
  if (!c) return false;
  const cs = end + c[0].length;
  return !/[\w$]\s*\(|\bthrow\b/.test(m.slice(cs, matchClose(m, cs) + 1)); // a catch that calls anything reports it
}

/** Does a failure of this call already throw into the caller (and is not swallowed)? */
function throwsOnFailure(ctx, call, fn) {
  const { m, raw, byName } = ctx;
  const last = call.callee.split('.').pop();
  const tail = m.slice(call.close + 1, stmtEnd(m, call.close + 1, fn.end));
  const args = raw.slice(call.open || call.start, call.close);
  const awaited = /\bawait\s+$/.test(m.slice(Math.max(0, call.start - 8), call.start));
  const helper = byName.get(last);
  const local = helper && /\bthrow\b|\breject\s*\(|reject\s*:\s*true/.test(m.slice(helper.start, helper.end));
  const prom = awaited && /^(?:exec|execFile|execa)$/.test(last) && !/reject\s*:\s*false|nothrow/.test(args);
  if (!(SYNC_THROWERS.has(last) || prom || local)) return false;
  const caught = handlerThrows(m, raw, tail, byName);
  if (caught !== null) return caught;
  return !trySwallows(m, call, fn);
}

function claimsInText(raw, from, to) {
  const lines = raw.slice(from, to).split('\n');
  for (const ln of lines) {
    if (!LOG_LINE_RE.test(ln)) continue;
    const strs = ln.replace(/\/\/.*$/, '').match(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g) || [];
    if (strs.some((s) => PAST_WORDS.test(s) && !NEGATED_PAST.test(s))) return true;
  }
  return false;
}

function readsBack(ctx, calls, call, fn) {
  const { m } = ctx;
  const readish = (c) => (isReadVerb(c.tokens) || (c.tokens.length === 0 && c.callee === call.callee)) && effectVerb(c.tokens) === null;
  const later = calls.filter((c) => c.start > call.close && c.start < fn.end && readish(c));
  const fsChecks = [];
  const re = /\b(?:existsSync|statSync|lstatSync|accessSync|access|stat|lstat|exists)\s*\(/g;
  const body = m.slice(call.close, fn.end);
  let r;
  while ((r = re.exec(body)) !== null) fsChecks.push({ start: call.close + r.index });
  return [...later, ...fsChecks].some((c) => !isDiscarded(m, c.start, fn));
}

function scanDiscarded(ctx, calls, fns, out) {
  for (const call of calls) {
    const verb = effectVerb(call.tokens);
    const fn = verb && innermost(fns, call.start);
    if (!fn || !isDiscarded(ctx.m, call.start, fn)) continue;
    if (throwsOnFailure(ctx, call, fn) || readsBack(ctx, calls, call, fn)) continue;
    const nameClaim = !!fn.name && NAME_VERBS.has(nameWords(fn.name)[0]);
    const textClaim = claimsInText(ctx.raw, call.close, fn.end);
    const [ls, le] = lineBounds(ctx.raw, call.start);
    const best = MARK_RE.test(ctx.raw.slice(ls, le)) || (fn.name && /best.?effort/i.test(fn.name));
    if (!(nameClaim || textClaim) || (best && !textClaim)) continue;
    out.push({
      rule: 'command-result-discarded', severity: 'warning', offset: call.start,
      message: `\`${verb}\` runs and its result is thrown away in ${fn.name ? `\`${fn.name}\`` : 'a function'} that reports the outcome; a failed or ignored command is reported as done.`,
      fix: 'Read the exit status (or read the state back, e.g. `systemctl is-active`) and report the real outcome, or return the result to the caller.',
    });
  }
}

function deferredRegions(m, fn) {
  const body = m.slice(fn.start, fn.end);
  const regs = [];
  const re = /([A-Za-z_$][\w$.]*)\s*\(/g;
  let r;
  while ((r = re.exec(body)) !== null) {
    const open = fn.start + r.index + r[0].length - 1;
    const last = r[1].split('.').pop();
    const close = matchClose(m, open);
    if (close < 0) continue;
    const unawaited = /^(?:then|catch|finally)$/.test(last) && chainUnawaited(m, fn.start + r.index);
    if (DEFERRERS.has(last) || unawaited) regs.push({ open, close, last });
  }
  return regs;
}

function chainUnawaited(m, at) {
  let [ls] = lineBounds(m, at);
  while (/^\s*\./.test(m.slice(ls, at)) && ls > 0) [ls] = lineBounds(m, ls - 1);
  const head = m.slice(ls, at);
  return !/\b(?:return|await)\b|=(?!=)|=>|\(\s*$/.test(head.slice(0, 60)) && !/^\s*\)/.test(head);
}

function effectOffsets(ctx, calls, fn) {
  const out = calls.filter((c) => c.start >= fn.start && c.start < fn.end && effectVerb(c.tokens)).map((c) => c.start);
  const body = ctx.m.slice(fn.start, fn.end);
  EFFECT_RE.lastIndex = 0;
  let r;
  while ((r = EFFECT_RE.exec(body)) !== null) out.push(fn.start + r.index);
  return out;
}

function returnsPromiseOfEffect(m, fn, regs) {
  const re = /new\s+Promise\s*\(/g;
  const body = m.slice(fn.start, fn.end);
  let r;
  while ((r = re.exec(body)) !== null) {
    const at = fn.start + r.index;
    const close = matchClose(m, at + r[0].length - 1);
    const [ls] = lineBounds(m, at);
    if (/\b(?:return|await)\s*$/.test(m.slice(ls, at)) && regs.some((g) => g.open > at && g.close < close)) return true;
  }
  return false;
}

function deferredOnly(ctx, calls, fn) {
  const regs = deferredRegions(ctx.m, fn);
  if (regs.length === 0) return false;
  const effects = effectOffsets(ctx, calls, fn);
  const inReg = (o) => regs.some((g) => o > g.open && o < g.close);
  if (effects.length === 0 || !effects.every(inReg)) return false;
  return !returnsPromiseOfEffect(ctx.m, fn, regs);
}

function callerClaim(ctx, site, g, f) {
  const { m, raw } = ctx;
  const blk = openerBefore(m, site, g ? g.start : 0);
  const blockEnd = blk && blk.c === '{' ? matchClose(m, blk.at) : (g ? g.end : m.length);
  const from = stmtEnd(m, site, blockEnd);
  const aw = /\bawait\b/.exec(m.slice(from, blockEnd));
  const to = aw ? from + aw.index : blockEnd;
  if (claimsInText(raw, from, to)) return 'says the outcome in the past tense';
  if (NAME_VERBS.has(nameWords(f.name)[0]) && FOLLOW_RM_RE.test(m.slice(from, to))) return 'deletes what the process depends on';
  return null;
}

function scanDeferred(ctx, calls, fns, out) {
  const named = fns.filter((f) => f.name && !f.expr);
  for (const f of named) {
    if (named.filter((x) => x.name === f.name).length !== 1 || !deferredOnly(ctx, calls, f)) continue;
    const re = new RegExp(`(?<![\\w$])(?:[\\w$]+\\.)*${f.name.replace(/\$/g, '\\$')}\\s*\\(`, 'g');
    let r;
    while ((r = re.exec(ctx.m)) !== null) {
      if (r.index >= f.start && r.index < f.end) continue;
      if (/\bfunction\s+$/.test(ctx.m.slice(Math.max(0, r.index - 12), r.index))) continue;
      const why = callerClaim(ctx, r.index, innermost(fns, r.index), f);
      if (why) out.push({
        rule: 'success-before-deferred-effect', severity: 'warning', offset: r.index,
        message: `\`${f.name}\` only schedules its effect (a timer or an unawaited chain) and returns; this caller ${why} before it has happened.`,
        fix: 'Return a promise that resolves after the effect (and await it), or verify the state, or word the log as scheduled.',
      });
    }
  }
}

const QUICK_RE = /systemctl|\bkill|pkill|docker|kubectl|\brm\b|umount|launchctl|pm2|setTimeout|setImmediate|queueMicrotask|\.then\(|\.close\(|unlink|rmSync|rmdir/;

/** Entry point: `[{ rule, offset, message, fix, severity }]` for one production file. */
function scanOutcome(content, masked) {
  if (!QUICK_RE.test(content)) return [];
  const fns = extractFunctions(masked);
  const byName = new Map(fns.filter((f) => f.name).map((f) => [f.name, f]));
  const ctx = { m: masked, raw: content, byName };
  const calls = findCommandCalls(content, masked);
  const out = [];
  scanDiscarded(ctx, calls, fns, out);
  scanDeferred(ctx, calls, fns, out);
  return out;
}

module.exports = { scanOutcome };
