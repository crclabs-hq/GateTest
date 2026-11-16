'use strict';
/**
 * The structure of one masked handler (strings and comments blanked, offsets kept), for webhook-verification.js.
 *
 * Linear by construction. Two passes over the text build `match` (partner of every bracket), `parent` (the
 * innermost enclosing group of every position) and `endAt` (the end of the simple statement that starts at every
 * position), so no statement is ever re-scanned from each `if` that precedes it. `if` statements are parsed from the
 * LAST to the first, so a braceless `if (a) if (b) ...` chain finds the inner one already parsed (no recursion).
 *
 * Work is COUNTED, never timed: every loop charges `c.steps` before it works and `charge` throws BudgetExceeded the
 * moment the limit is passed; the caller reports "not checked", never a verdict.
 */

class BudgetExceeded extends Error {}

function charge(c, n) {
  c.steps += n;
  if (c.steps > c.limit) throw new BudgetExceeded('webhook flow analysis budget exceeded');
}

const CONTROL = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'else', 'try', 'do', 'finally', 'return', 'typeof', 'await']);

function skipWs(t, i) {
  let k = i;
  while (k < t.length && /\s/.test(t[k])) k += 1;
  return k;
}

/** Is the `{` at `o` the body of a function (arrow, `function`, method)? Uses only text and partners before `o`. */
function isFnOpen(t, match, o) {
  let k = o - 1;
  while (k >= 0 && o - k < 40 && /\s/.test(t[k])) k -= 1;
  if (k < 1) return false;
  if (t[k] === '>' && t[k - 1] === '=') return true;
  if (t[k] !== ')' || match[k] < 0) return false;
  let j = match[k] - 1;
  while (j >= 0 && match[k] - j < 40 && /\s/.test(t[j])) j -= 1;
  const end = j + 1;
  while (j >= 0 && /[\w$]/.test(t[j])) j -= 1;
  const word = t.slice(j + 1, end);
  return word !== '' && !CONTROL.has(word);
}

/** Forward pass: match, parent, fnOpens (ascending `{` of function bodies). */
function forwardPass(c) {
  const { t } = c;
  const n = t.length;
  charge(c, n);
  const match = new Int32Array(n).fill(-1);
  const parent = new Int32Array(n).fill(-1);
  const stack = [];
  const fnOpens = [];
  for (let i = 0; i < n; i += 1) {
    const ch = t.charCodeAt(i);
    parent[i] = stack.length ? stack[stack.length - 1] : -1;
    if (ch === 40 || ch === 91 || ch === 123) {
      if (ch === 123 && isFnOpen(t, match, i)) fnOpens.push(i);
      stack.push(i);
    } else if (ch === 41 || ch === 93 || ch === 125) {
      const o = stack.pop();
      if (o !== undefined) { match[o] = i; match[i] = o; }
      parent[i] = stack.length ? stack[stack.length - 1] : -1;
    }
  }
  Object.assign(c, { match, parent, fnOpens });
}

/** Does a newline at `i` end a statement? (not when the line ends in an operator or the next begins with one) */
function newlineEnds(t, i) {
  const prev = /(\S)\s*$/.exec(t.slice(Math.max(0, i - 40), i));
  const next = /\S/.exec(t.slice(i, i + 80));
  return !(prev && '([{,=+-*/&|?:.<>!%^~'.includes(prev[1])) && !(next && '.?:,+*/&|=<>%^'.includes(next[0]));
}

/** Backward pass: endAt[i] = end (exclusive) of the simple statement starting at i, within its own group. */
function backwardPass(c) {
  const { t, match, parent } = c;
  const n = t.length;
  charge(c, n);
  const endAt = new Int32Array(n);
  const next = new Int32Array(n + 1).fill(n); // slot parent+1: the nearest terminator to the right in that group
  for (let i = n - 1; i >= 0; i -= 1) {
    const ch = t[i];
    const slot = parent[i] + 1;
    if ((ch === ')' || ch === ']' || ch === '}') && match[i] >= 0) next[match[i] + 1] = i;
    if (ch === ';') next[slot] = i + 1;
    else if (ch === '\n' && newlineEnds(t, i)) next[slot] = i;
    endAt[i] = next[slot];
  }
  c.endAt = endAt;
}

function branch(c, from, byAt) {
  const { t, match } = c;
  const i = skipWs(t, from);
  if (t[i] === '{' && match[i] > i) return { start: i + 1, end: match[i], next: match[i] + 1 };
  const inner = byAt.get(i);
  if (inner) return { start: i, end: inner.end, next: inner.end, elseIf: inner };
  const e = Math.max(c.endAt[Math.min(i, t.length - 1)], i);
  return { start: i, end: e, next: e };
}

/** { at, open, close, th, els, end } for the `if` at `at`, or null. `byAt` holds the already-parsed later ifs. */
function parseIf(c, at, byAt) {
  const { t, match } = c;
  const open = t.indexOf('(', at);
  const close = open < 0 ? -1 : match[open];
  if (close < 0) return null;
  const th = branch(c, close + 1, byAt);
  const k = skipWs(t, th.next);
  if (t.startsWith('else', k) && !/[\w$]/.test(t[k + 4] || '')) {
    const els = branch(c, k + 4, byAt);
    return { at, open, close, th, els, end: els.next };
  }
  return { at, open, close, th, els: null, end: th.next };
}

function collectIfs(c) {
  const ms = [...c.t.matchAll(/\bif\s*\(/g)];
  charge(c, ms.length * 4);
  const byAt = new Map();
  for (let k = ms.length - 1; k >= 0; k -= 1) {
    const info = parseIf(c, ms[k].index, byAt);
    if (info) byAt.set(ms[k].index, info);
  }
  c.ifs = [...byAt.values()].sort((a, b) => a.at - b.at);
  for (const f of c.ifs) if (f.els && f.els.elseIf) f.els.elseIf.parentIf = f;
}

function makeFlow(t, limit) {
  const c = { t, steps: 0, limit: limit === undefined ? 16 * t.length + 200000 : limit };
  forwardPass(c);
  backwardPass(c);
  collectIfs(c);
  return c;
}

/** Index of the first element of `list` whose `at` is >= x. */
function lowerBound(list, x) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].at < x) lo = mid + 1; else hi = mid; }
  return lo;
}

/** End of the block that contains `pos`: the verified code of a gate at `pos` cannot outlive it. */
function blockEndOf(c, pos) {
  const p = c.parent[pos];
  return p >= 0 && c.match[p] > 0 ? c.match[p] : c.t.length;
}

const EXIT_RE = /\b(?:return|throw)\b|\bprocess\s*\.\s*exit\s*\(|\bctx\s*\.\s*throw\s*\(/;

/** Does the branch exit at its own level? Nested blocks and nested `if` statements (a conditional exit) are not looked into. */
function exitsStrict(c, r) {
  const { t, match } = c;
  let out = '';
  const piece = (from, to) => {
    for (let i = from; i < to;) {
      const o = t.indexOf('{', i);
      if (o < 0 || o >= to) { charge(c, to - i + 1); out += t.slice(i, to); return; }
      charge(c, o - i + 2);
      out += `${t.slice(i, o)} `;
      i = match[o] > o ? match[o] + 1 : o + 1;
    }
  };
  let pos = r.start;
  let lo = lowerBound(c.ifs, pos);
  while (lo < c.ifs.length && c.ifs[lo].at < r.end) {
    charge(c, 2);
    piece(pos, c.ifs[lo].at);
    pos = Math.min(c.ifs[lo].end, r.end);
    lo = lowerBound(c.ifs, pos);
  }
  piece(pos, r.end);
  return EXIT_RE.test(out);
}

/** Did every earlier branch of this `else if` chain exit? (then the code after the chain ran this condition) */
function chainExits(c, f) {
  for (let p = f.parentIf; p; p = p.parentIf) {
    if (p.exitMemo === undefined) p.exitMemo = exitsStrict(c, p.th);
    if (!p.exitMemo) return false;
  }
  return true;
}
// ─── signature reads, same-file helpers, try blocks, ranges ───
const DEF_RE = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]{0,200}\)\s*(?::[^=]{0,40})?=>|[A-Za-z_$][\w$]*\s*=>)/g;
const SIGNATURE_HEADER_NAME_RE = /signature|hmac/i;
const SIG_NAME_RE = /sig|hmac|digest/i; // a header or field a comparison may be about (x-sig counts; it does not make a route a receiver)

const HEADER_READ_RES = [
  /\b(?:req|request|ctx\s*\.\s*request|c\s*\.\s*req)\s*\.\s*headers\s*\[\s*(['"`])( *)\1\s*\]/gd,
  /\.\s*(?:header|get|getHeader)\s*\(\s*(['"`])( *)\1\s*\)/gd,
];

/** Header names a handler reads in code: [{ name, index }]. */
function headerReads(masked, raw) {
  const out = [];
  for (const re of HEADER_READ_RES) {
    for (const m of masked.matchAll(re)) out.push({ name: raw.slice(m.indices[2][0], m.indices[2][1]).toLowerCase(), index: m.index });
  }
  return out;
}

/** A provider signature header (`stripe-signature`, `x-hub-signature-256`, `x-slack-signature`, any `*-hmac-*`) is read in code. */
function signatureHeaderRead(masked, raw) {
  return headerReads(masked, raw).some((h) => SIGNATURE_HEADER_NAME_RE.test(h.name));
}

function sortedSigReads(reads) {
  return reads.filter((r) => SIG_NAME_RE.test(r.name)).map((r) => r.index).sort((a, b) => a - b);
}

/** Is there a signature read at an offset in [from, to)? (binary search) */
function hasRead(sorted, from, to) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] < from) lo = mid + 1; else hi = mid; }
  return lo < sorted.length && sorted[lo] < to;
}

function fileInfo(c) {
  const f = c.file;
  if (fileInfo.cache && fileInfo.cache.masked === f.masked) return fileInfo.cache;
  const defs = new Map();
  for (const m of f.masked.matchAll(DEF_RE)) if (!defs.has(m[1] || m[2])) defs.set(m[1] || m[2], m.index);
  fileInfo.cache = { masked: f.masked, defs, helpers: new Map(), reads: sortedSigReads(headerReads(f.masked, f.raw)) };
  return fileInfo.cache;
}

/** The text of the same-file helper definition starting at `at` (its block or its expression body, bounded). */
function helperBody(masked, at) {
  const s = masked.slice(at, at + 4000);
  const arrow = s.search(/=>/);
  const brace = s.indexOf('{');
  if (arrow >= 0 && (brace < 0 || arrow < brace)) return { from: at + arrow, to: at + arrow + Math.min(800, (s.indexOf(';', arrow) + 1) || 800) };
  if (brace < 0) return null;
  let depth = 0;
  for (let k = brace; k < s.length; k += 1) {
    if (s[k] === '{') depth += 1;
    else if (s[k] === '}' && --depth === 0) return { from: at + brace, to: at + k + 1 };
  }
  return null;
}

function collectTries(c) {
  const { t, match } = c;
  const out = [];
  for (const m of t.matchAll(/\btry\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    if (match[open] < 0) continue;
    const k = skipWs(t, match[open] + 1);
    let catchR = null;
    if (t.startsWith('catch', k)) {
      let j = skipWs(t, k + 5);
      if (t[j] === '(' && match[j] > j) j = skipWs(t, match[j] + 1);
      if (t[j] === '{' && match[j] > j) catchR = { start: j + 1, end: match[j] };
    }
    out.push({ start: m.index, open, end: match[open], catchR });
  }
  charge(c, out.length * 4);
  return out;
}

/** End of the code a gate at `pos` verifies: its block, or the code after the try when the gate sits in a try whose catch exits too. */
function verifiedEnd(c, pos) {
  let at = pos;
  for (;;) {
    const p = c.parent[at];
    const trying = p >= 0 ? c.tryByOpen.get(p) : undefined;
    if (!trying || !trying.catchR || !exitsStrict(c, trying.catchR)) return blockEndOf(c, at);
    at = trying.start;
  }
}

function mergeRanges(list) {
  const sorted = list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const r of sorted) {
    if (out.length && r[0] <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

function within(ranges, x) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (x < ranges[mid][0]) hi = mid - 1;
    else if (x >= ranges[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

module.exports = { BudgetExceeded, charge, makeFlow, skipWs, exitsStrict, chainExits, blockEndOf, lowerBound, headerReads, signatureHeaderRead, sortedSigReads, hasRead, fileInfo, helperBody, collectTries, verifiedEnd, mergeRanges, within, SIG_NAME_RE };
