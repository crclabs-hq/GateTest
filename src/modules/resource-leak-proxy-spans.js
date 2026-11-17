'use strict';
/**
 * Function spans and per-function structure for the proxy-stream rules (resource-leak-proxy-stream.js).
 *
 * Review of 9391bebb: each function's own text copied every nested child's span into it, so a function
 * nested D deep cost O(D * n) time and memory before any budget check (55 KB of nested arrows took 5 s;
 * ~100 KB of nested `for (;;) {` ran the scanner out of heap). Now a loop body is not a function span,
 * functions nested deeper than DEPTH_CAP make the file "not checked", and own texts are built one at a
 * time, each charged to the budget before it is built, so the total work is at most DEPTH_CAP * n.
 */

const ID = '[A-Za-z_$][\\w$]*';
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'else', 'return', 'typeof', 'new']);
const DEPTH_CAP = 32;
const NAME_AT_END = new RegExp(`(${ID})$`);

function isFunctionPrefix(prefix) {
  const p = prefix.trim();
  if (/=>$/.test(p)) return true;
  const ann = /\)\s*:\s*[^(){};]+$/.exec(p);
  const end = ann ? ann.index : (p.endsWith(')') ? p.length - 1 : -1);
  if (end < 0) return false;
  let d = 0;
  let open = -1;
  for (let i = end; i >= 0; i -= 1) {
    if (p[i] === ')') d += 1;
    else if (p[i] === '(' && (d -= 1) === 0) { open = i; break; }
  }
  if (open < 0) return true;
  const before = p.slice(0, open).replace(/<[^<>]*>\s*$/, '').trimEnd();
  const m = NAME_AT_END.exec(before);
  return !!m && !KEYWORDS.has(m[1]);
}

/**
 * [open, close] of every function body in masked text `m`, or null when the braces do not balance. A `;`
 * inside parentheses (a `for (init; cond; step)` header) does not start a new prefix, so the header stays
 * in the prefix and its body is a loop, not a function; so does a `{...}` inside the parentheses.
 */
function functionSpans(m) {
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
      const prefix = m.slice(Math.max(last + 1, i - 600), i);
      stack.push({ open: i, fn: isFunctionPrefix(prefix), parens, last });
      parens = 0;
      last = i;
    }
  }
  return stack.length ? null : spans;
}

/**
 * The functions of `m` as lazy own texts (each function's text with every nested function blanked,
 * newlines kept), or null when functions nest deeper than DEPTH_CAP. Iterating builds one text at a
 * time; each is charged to `budget` before it is built, and iteration ends once the budget is spent.
 */
function ownTexts(m, spans, budget) {
  const sorted = spans.map((s) => ({ s, kids: [] })).sort((a, b) => a.s[0] - b.s[0]);
  const stack = [];
  for (const node of sorted) {
    while (stack.length && stack[stack.length - 1].s[1] < node.s[0]) stack.pop();
    if (stack.length) stack[stack.length - 1].kids.push(node.s);
    stack.push(node);
    if (stack.length > DEPTH_CAP) return null;
  }
  return (function* texts() {
    for (const node of sorted) {
      budget.n -= node.s[1] - node.s[0] - 1;
      if (budget.n < 0) return;
      const base = node.s[0] + 1;
      let out = '';
      let at = base;
      for (const k of node.kids) { out += m.slice(at, k[0]) + m.slice(k[0], k[1] + 1).replace(/[^\n]/g, ' '); at = k[1] + 1; }
      yield { span: node.s, base, text: out + m.slice(at, node.s[1]) };
    }
  }());
}

/**
 * Bracket pairs of one function's masked text, the innermost open brace before every offset, and
 * stmt[i]: one past the last `;`, `{` or `}` at or before offset i (0 when there is none), and
 * semi[i]: the first `;` at or after offset i (-1 when there is none).
 */
function structure(t) {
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
