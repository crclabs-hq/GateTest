'use strict';
/**
 * Does a path from an upstream body read answer with the upstream's status or headers? Part of the
 * proxy-stream rules (resource-leak-proxy-stream.js); every scan is charged through
 * resource-leak-proxy-budget.js.
 *
 * Review of c6daa6da: each nested `new Response(` sliced its arguments and re-ran the status, headers
 * and JSON patterns over them, so `new Response(b, new Response(b, ...))` was quadratic and came back
 * checked. Arguments are now positions (callArgs), and each pattern runs once per function over its
 * text; an argument range asks the sorted match list by binary search.
 */

const B = require('./resource-leak-proxy-budget');
const { ID, RESP } = require('./resource-leak-proxy-index');

const EXIT_RE = /(?<![\w$])(?:return|throw)(?![\w$])/;
// A whole identifier not after a `.`: one pattern and a name set, not one compiled regex per buffered value.
const NAME_RE = new RegExp(`(?<![\\w$.])${ID}(?![\\w$])`, 'g');
const NEW_RESP_RE = new RegExp(`\\bnew\\s+${RESP}\\s*\\(`, 'g');
const JSON_REENCODE = /\.json\s*\(|JSON\s*\.\s*stringify\s*\(/;
const JSON_REENCODE_G = new RegExp(JSON_REENCODE.source, 'g');
const HEADERS_G = /\bheaders\b/g;
const EXIT_G = new RegExp(EXIT_RE.source, 'g');
const AWAIT_RE = /\bawait\s/;
const CALL_HEAD = /^\.\w+\s*\(/;
const IS_WS = /\s/;
// A JSON re-encode split by the comma between two arguments (`x.json` `, (`) is looked for this far either side.
const JOIN_WINDOW = 400;

const esc = (b, v) => B.replace(b, v, /\$/g, '\\$');

/** Sorted [start, end] of every match of global `re` over the function text, once per key (every start, overlapping, when asked). */
function matches(F, key, re, overlapping = false) {
  F.matches ||= new Map();
  if (!F.matches.has(key)) {
    const out = [];
    re.lastIndex = 0;
    for (let m = B.exec(F.budget, re, F.own); m; m = B.exec(F.budget, re, F.own)) {
      out.push([m.index, m.index + m[0].length]);
      if (overlapping || !m[0].length) re.lastIndex = m.index + 1;
    }
    F.matches.set(key, out);
  }
  return F.matches.get(key);
}

/** Is a match of the list wholly inside [lo, hi)? Matches do not overlap, so the first that starts at lo or later decides. */
function matchIn(list, lo, hi) {
  let a = 0;
  let z = list.length;
  while (a < z) { const mid = (a + z) >> 1; if (list[mid][0] < lo) a = mid + 1; else z = mid; }
  return a < list.length && list[a][1] <= hi;
}

/** Arguments of a call whose `(` is at `open`: { open, comma, close }, comma the first depth-0 `,` or -1. */
function callArgs(F, open) {
  const { own, S } = F;
  const close = S.pair[open];
  if (close < 0) return null;
  let i = open + 1;
  let comma = -1;
  let steps = 1; // characters looked at; a bracket pair is stepped over in one
  for (; i < close; i += 1, steps += 1) {
    const c = own[i];
    if ((c === '(' || c === '[' || c === '{') && S.pair[i] > i) { i = S.pair[i]; continue; }
    if (c === ',') { comma = i; break; }
  }
  B.charge(F.budget, steps);
  return { open, comma, close };
}

/** The per-response patterns, compiled once per function and response name. */
function forwardRes(F, v) {
  F.fwd ||= new Map();
  if (!F.fwd.has(v)) {
    const b = F.budget;
    const ve = esc(b, v); // an identifier with each `$` escaped
    B.charge(b, 4 * (ve.length + 64)); // four patterns compiled from it
    F.fwd.set(v, {
      field: new RegExp(`\\b${ve}\\.(?:status|statusText|headers)\\b(?!\\s*\\.\\s*(?:get|has)\\b)`, 'g'),
      copy: new RegExp(`(?:new\\s+Headers\\s*\\(\\s*|of\\s+|\\.\\.\\.|Object\\.fromEntries\\s*\\(\\s*)${ve}\\.headers\\b|${ve}\\.headers\\.(?:forEach|entries)`, 'g'),
      ret: new RegExp(`\\breturn\\s+(?:await\\s+)?${ve}`, 'g'),
      ex: new RegExp(`\\.(?:status|writeHead|setHeader|header|set)\\s*\\(\\s*${ve}\\.(?:status|statusCode|headers)\\b`, 'g'),
    });
  }
  return F.fwd.get(v);
}

/** Does `new Response(args)` re-encode JSON in its arguments (read as the two arguments joined, as before)? */
function reencodes(F, a) {
  const list = matches(F, 'json', JSON_REENCODE_G);
  const firstEnd = a.comma < 0 ? a.close : a.comma;
  if (matchIn(list, a.open + 1, firstEnd)) return true;
  if (a.comma < 0) return false;
  if (matchIn(list, a.comma + 1, a.close)) return true;
  const left = B.slice(F.budget, F.own, Math.max(a.open + 1, a.comma - JOIN_WINDOW), a.comma);
  const right = B.slice(F.budget, F.own, a.comma + 1, Math.min(a.close, a.comma + 1 + JOIN_WINDOW));
  return B.test(F.budget, JSON_REENCODE, left + right);
}

/** Is the init (second argument) exactly the name `v`, around whitespace? */
function initIs(F, a, v) {
  const { own } = F;
  let s = a.comma + 1;
  let e = a.close;
  while (s < e && IS_WS.test(own[s])) s += 1;
  while (e > s && IS_WS.test(own[e - 1])) e -= 1;
  B.charge(F.budget, (s - a.comma) + (a.close - e) + 1);
  return e - s === v.length && B.slice(F.budget, own, s, e) === v;
}

/** Index of the first entry of sorted `list` whose `key(x)` is at least `lo`. */
function firstFrom(list, lo, key = (x) => x) {
  let a = 0;
  let z = list.length;
  while (a < z) { const mid = (a + z) >> 1; if (key(list[mid]) < lo) a = mid + 1; else z = mid; }
  return a;
}

/**
 * What answers with upstream `v`, for reads of kind `kind`, as sorted lists over the function, built once
 * per (v, kind): `uncond` holds every `new Response(` whose init names v's status or headers or is v;
 * `cond` those whose init only mentions `headers` (a forward only when v's headers were copied in the
 * same range); `ret` every `return v` with the first offset that ends it (`;`, `)`, `}` or a newline).
 */
function answers(F, v, kind) {
  F.answers ||= new Map();
  const key = `${kind}\u0000${v}`;
  if (F.answers.has(key)) return F.answers.get(key);
  const { own } = F;
  const b = F.budget;
  const R = forwardRes(F, v);
  const out = { R, uncond: [], cond: [], ret: [], retMin: [] };
  for (const [at, end] of matches(F, 'response', NEW_RESP_RE)) {
    const a = callArgs(F, end - 1);
    if (!a || (kind === 'json' && reencodes(F, a)) || a.comma < 0) continue;
    if (matchIn(matches(F, `field\u0000${v}`, R.field), a.comma + 1, a.close) || initIs(F, a, v)) out.uncond.push(at);
    else if (matchIn(matches(F, 'headers', HEADERS_G), a.comma + 1, a.close)) out.cond.push(at);
  }
  for (const [at, end] of matches(F, `ret\u0000${v}`, R.ret)) {
    let q = end;
    while (q < own.length && IS_WS.test(own[q]) && own[q] !== '\n') q += 1;
    B.charge(b, q - end + 1);
    out.ret.push({ at, endsAt: q < own.length && (own[q] === '\n' || RET_END.has(own[q])) ? q : Infinity });
  }
  // retMin[i]: the smallest end of the returns from i on, so "a return in [from, to)" is one lookup.
  out.retMin = new Array(out.ret.length);
  for (let i = out.ret.length - 1, m = Infinity; i >= 0; i -= 1) { m = Math.min(m, out.ret[i].endsAt); out.retMin[i] = m; }
  F.answers.set(key, out);
  return out;
}
const RET_END = new Set([';', ')', '}']);

/**
 * The `.status(v.status)`-style calls of a block that carry a buffered value, read as a scan of
 * own[from, to) would read them: each call's text runs to a `;`, 500 characters or `to`, and the next
 * call is looked for after it. hit[i] answers "a scan from call i finds one", so a read's question is
 * one lookup. Built once per (block end, v, kind, buffered name).
 */
function exChain(F, A, v, kind, bufName, bufs, lo, to) {
  F.chains ||= new Map();
  const key = `${lo}\u0000${to}\u0000${kind}\u0000${v}\u0000${bufName}`;
  if (!F.chains.has(key)) {
    const { own, S } = F;
    const b = F.budget;
    const all = matches(F, `ex\u0000${v}`, A.R.ex, true);
    const first = firstFrom(all, lo, (c) => c[0]);
    const last = firstFrom(all, to, (c) => c[0]);
    B.charge(b, 2 * (last - first) + 1);
    const calls = [];
    for (let i = first; i < last; i += 1) if (all[i][1] <= to) calls.push(all[i]);
    const hit = new Array(calls.length + 1).fill(false);
    for (let i = calls.length - 1; i >= 0; i -= 1) {
      const [at, coreEnd] = calls[i];
      const semi = S.semi[coreEnd];
      const end = Math.min(coreEnd + 500, semi < 0 ? own.length : semi, to);
      const text = B.slice(b, own, at, end);
      const carries = (B.test(b, AWAIT_RE, text) || namesBuf(b, text, bufs))
        && !(kind === 'json' && B.test(b, JSON_REENCODE, B.replace(b, text, CALL_HEAD, '')));
      hit[i] = carries || hit[firstFrom(calls, end, (c) => c[0])];
    }
    F.chains.set(key, { calls, hit });
  }
  return F.chains.get(key);
}

function namesBuf(b, text, bufs) {
  NAME_RE.lastIndex = 0;
  for (let n = B.exec(b, NAME_RE, text); n; n = B.exec(b, NAME_RE, text)) if (bufs.has(n[0])) return true;
  return false;
}

/** Does own[from, to) answer with upstream `v`? The same questions a scan of that text asked, answered from indexes. */
function forwardIn(F, from, to, blockOpen, v, kind, bufName, bufs) {
  const A = answers(F, v, kind);
  B.charge(F.budget, 4 * 20);
  const u = firstFrom(A.uncond, from);
  if (u < A.uncond.length && A.uncond[u] < to) return true;
  const c = firstFrom(A.cond, from);
  if (c < A.cond.length && A.cond[c] < to && matchIn(matches(F, `copy\u0000${v}`, A.R.copy), from, to)) return true;
  const r = firstFrom(A.ret, from, (x) => x.at);
  if (r < A.ret.length && A.retMin[r] < to) return true;
  const ch = exChain(F, A, v, kind, bufName, bufs, blockOpen, to);
  const k = firstFrom(ch.calls, from, (x) => x[0]);
  return k < ch.calls.length && ch.hit[k];
}

/**
 * Does a path from the read at `at` answer with the upstream? Walks out block by block; stops at the first
 * exit. Past the read's own block the walk depends only on the block it left, so each block's answer is
 * kept: many reads deep in one nest walk the nest once (the review shape deepIfGuard walked it per read).
 */
function forwardedAfter(F, at, v, kind, bufName, bufs) {
  const { own, S } = F;
  F.outward ||= new Map();
  const tag = `${kind}\u0000${v}\u0000${bufName}\u0000`;
  let open = S.brace[at];
  let close = open >= 0 ? S.pair[open] : own.length;
  let from = S.stmt[at];
  const exits = matches(F, 'exit', EXIT_G);
  const left = []; // blocks walked out of, whose outward answer is this walk's answer
  let answer;
  for (;;) {
    B.charge(F.budget, 8);
    if (left.length && F.outward.has(tag + left[left.length - 1])) { answer = F.outward.get(tag + left[left.length - 1]); break; }
    const to = close < 0 ? own.length : close;
    if (forwardIn(F, from, to, Math.max(open, 0), v, kind, bufName, bufs)) { answer = true; break; }
    if (matchIn(exits, from, to) || open < 0 || close < 0) { answer = false; break; }
    left.push(open);
    from = close;
    open = S.brace[open];
    close = open >= 0 ? S.pair[open] : own.length;
  }
  for (const o of left) F.outward.set(tag + o, answer);
  return answer;
}

module.exports = { forwardedAfter, EXIT_RE, esc };
