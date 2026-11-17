'use strict';
/**
 * Function spans and per-function structure for the proxy-stream rules (resource-leak-proxy-stream.js).
 *
 * Review of 9391bebb: each function's own text copied every nested child's span into it, so a function
 * nested D deep cost O(D * n) time and memory before any budget check (55 KB of nested arrows took 5 s;
 * ~100 KB of nested `for (;;) {` ran the scanner out of heap). Now a loop body is not a function span,
 * functions nested deeper than DEPTH_CAP make the file "not checked", and own texts are built one at a
 * time, each charged to the budget before it is built, so the total work is at most DEPTH_CAP * n.
 * Review of c6daa6da: the prefix test ran end-anchored regexes over a 600-character window per `{`
 * before any budget existed (5.7 s/MB). It now walks the prefix back once, charged.
 */

const B = require('./resource-leak-proxy-budget');

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'else', 'return', 'typeof', 'new']);
const KEYWORD_MAX = 6;
const DEPTH_CAP = 32;
const IS_WS = /\s/;
const IS_IDCHAR = /[\w$]/;
const IS_IDSTART = /[A-Za-z_$]/;
const STOPS = new Set(['(', ')', '{', '}', ';']);

/** End of p[lo, e) before its trailing whitespace. */
function trimmedEnd(p, lo, e) {
  let k = e;
  while (k > lo && IS_WS.test(p[k - 1])) k -= 1;
  return k;
}

/**
 * Does m[from, to) (the text before a `{`) end a function head: `=>`, `name(...)`, `name(...): Type`?
 * Read in place by backward walks, each charged the distance it walks: no window is copied, and no
 * end-anchored regex retries from every position (review of c6daa6da: 5.7 s/MB before any budget).
 */
function isFunctionPrefix(p, from, to, b) {
  let s = from;
  while (s < to && IS_WS.test(p[s])) s += 1;
  const n = trimmedEnd(p, s, to);
  B.charge(b, (s - from) + (to - n) + 1);
  if (n <= s) return false;
  if (p[n - 1] === '>' && p[n - 2] === '=' && n - 2 >= s) return true;
  // `) : Type` after the last bracket or `;` (the annotation holds none of them).
  let q = n - 1;
  while (q >= s && !STOPS.has(p[q])) q -= 1;
  B.charge(b, n - q);
  let end = -1;
  if (q >= s && p[q] === ')') {
    let c = q + 1;
    while (c < n && IS_WS.test(p[c])) c += 1;
    if (c < n && p[c] === ':' && c + 1 < n) end = q;
  }
  if (end < 0) end = p[n - 1] === ')' ? n - 1 : -1;
  if (end < 0) return false;
  let d = 0;
  let open = -1;
  let i = end;
  for (; i >= s; i -= 1) {
    if (p[i] === ')') d += 1;
    else if (p[i] === '(' && (d -= 1) === 0) { open = i; break; }
  }
  B.charge(b, end - i + 1);
  if (open < 0) return true;
  // Drop one trailing `<...>` (type parameters), then whitespace.
  let be = trimmedEnd(p, s, open);
  if (be > s && p[be - 1] === '>') {
    let j = be - 2;
    while (j >= s && p[j] !== '<' && p[j] !== '>') j -= 1;
    B.charge(b, be - j);
    if (j >= s && p[j] === '<') be = trimmedEnd(p, s, j);
  }
  let k = be;
  while (k > s && IS_IDCHAR.test(p[k - 1])) k -= 1;
  B.charge(b, open - k + 1);
  while (k < be && !IS_IDSTART.test(p[k])) k += 1;
  if (k >= be) return false;
  return be - k > KEYWORD_MAX || !KEYWORDS.has(B.slice(b, p, k, be)); // a longer word is no keyword, and is not hashed
}

/**
 * [open, close] of every function body in masked text `m`, or null when the braces do not balance. A `;`
 * inside parentheses (a `for (init; cond; step)` header) does not start a new prefix, so the header stays
 * in the prefix and its body is a loop, not a function; so does a `{...}` inside the parentheses.
 */
function functionSpans(m, b) {
  B.charge(b, 2 * m.length + 1);
  const spans = [];
  const stack = [];
  let last = -1;
  let parens = 0;
  for (let i = 0; i < m.length; i += 1) {
    const ch = m[i];
    if (ch === '(') parens += 1;
    else if (ch === ')') { if (parens > 0) parens -= 1; }
    else if (ch === ';') { if (parens === 0) last = i; }
    else if (ch === '}') {
      const top = stack.pop();
      if (top === undefined) return null;
      if (top.fn) spans.push([top.open, i]);
      parens = top.parens;
      // A brace inside parentheses (`for (const { a } of xs)`, `if (ok(r, {}))`) is part of the header: the
      // prefix of the next `{` runs from where it ran before this brace opened.
      last = parens > 0 ? top.last : i;
    } else if (ch === '{') {
      stack.push({ open: i, fn: isFunctionPrefix(m, Math.max(last + 1, i - 600), i, b), parens, last });
      parens = 0;
      last = i;
    }
  }
  return stack.length ? null : spans;
}

/**
 * The functions of `m` as lazy own texts (each function's text with every nested function blanked,
 * newlines kept), or null when functions nest deeper than DEPTH_CAP. Iterating builds one text at a
 * time, charged as it is built (BudgetSpent ends the iteration).
 */
function ownTexts(m, spans, b) {
  B.charge(b, 4 * spans.length + 1);
  const sorted = spans.map((s) => ({ s, kids: [] })).sort((x, y) => x.s[0] - y.s[0]);
  const stack = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const node = sorted[i];
    while (stack.length && stack[stack.length - 1].s[1] < node.s[0]) stack.pop();
    if (stack.length) stack[stack.length - 1].kids.push(node.s);
    stack.push(node);
    if (stack.length > DEPTH_CAP) return null;
  }
  let blank = null; // `m` with every character but a newline made a space, built once and sliced per child
  return (function* texts() {
    for (let i = 0; i < sorted.length; i += 1) {
      const node = sorted[i];
      const base = node.s[0] + 1;
      let out = '';
      let at = base;
      for (let j = 0; j < node.kids.length; j += 1) {
        const k = node.kids[j];
        blank ||= B.replace(b, m, /[^\n]/g, ' ');
        out += B.slice(b, m, at, k[0]) + B.slice(b, blank, k[0], k[1] + 1);
        at = k[1] + 1;
      }
      yield { span: node.s, base, text: out + B.slice(b, m, at, node.s[1]) };
    }
  }());
}

/**
 * Bracket pairs of one function's masked text, the innermost open brace before every offset,
 * stmt[i]: one past the last `;`, `{` or `}` at or before offset i (0 when there is none), and
 * semi[i]: the first `;` at or after offset i (-1 when there is none).
 */
function structure(t, b) {
  B.charge(b, 4 * t.length + 1);
  const pair = new Int32Array(t.length).fill(-1);
  const brace = new Int32Array(t.length + 1).fill(-1);
  const stmt = new Int32Array(t.length + 1);
  const stack = [];
  const braces = [];
  const OPEN = { ')': '(', ']': '[', '}': '{' };
  let lastStop = -1;
  for (let i = 0; i < t.length; i += 1) {
    brace[i] = braces.length ? braces[braces.length - 1] : -1;
    const c = t[i];
    if (c === ';' || c === '{' || c === '}') lastStop = i;
    stmt[i] = lastStop + 1;
    if (c === '(' || c === '[' || c === '{') { stack.push(i); if (c === '{') braces.push(i); }
    else if (OPEN[c] && stack.length && t[stack[stack.length - 1]] === OPEN[c]) {
      const o = stack.pop();
      pair[o] = i; pair[i] = o;
      if (c === '}') braces.pop();
    }
  }
  brace[t.length] = braces.length ? braces[braces.length - 1] : -1;
  stmt[t.length] = lastStop + 1;
  const semi = new Int32Array(t.length + 1);
  semi[t.length] = -1;
  for (let i = t.length - 1; i >= 0; i -= 1) semi[i] = t[i] === ';' ? i : semi[i + 1];
  return { pair, brace, stmt, semi };
}

module.exports = { functionSpans, ownTexts, structure, DEPTH_CAP };
