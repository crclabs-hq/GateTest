'use strict';
/**
 * Strict parser for a regex literal taken from a SCANNED repository
 * (half of src/core/safe-regex-match.js). A scanned repo's pattern is NEVER
 * handed to the JavaScript regex engine: V8 cannot time out a synchronous
 * regex, and two rounds of "prove it cheap, then execute" each left a bypass.
 * This parser reads the pattern into an AST that safe-regex-match.js turns
 * into a Thompson NFA and runs by state-set simulation (linear, no
 * backtracking).
 *
 * Supported: ^ $ . literals, escapes (\d \w \s \D \W \S \n \t \r \f \v \0 \xHH
 * \uHHHH and escaped punctuation), character classes with JS rules (`[]` is the
 * empty class, `[^]` any character, a `]` right after `[` or `[^` closes the
 * class), ? * + {n} {n,} {n,m} with an optional lazy `?`, and groups
 * ( ), (?: ) with alternation, nested and quantified. Anything else (back-
 * references, lookaround, named groups, \b, \p, class ranges over escapes,
 * `{`/`}`/`]` as literals, a trailing character the parser does not consume,
 * ANY code point >= 0x80 written as a character or as \xHH / \uHHHH / \u{...}, and the
 * `i` + `u` flags together). ASCII-only patterns are the supported language: under
 * `iu` JavaScript folds U+017F and U+212A to `s` and `k`, which this matcher does
 * not model, so it refuses rather than disagree with the real engine.
 * throws Unsupported: the pattern is "not verifiable". The parser never guesses.
 *
 * NOTE (later unification): origin/fix/rules-code-recall carries
 * src/core/regex-ambiguity.js, an AST for ambiguity analysis. This file does
 * not depend on that unmerged branch. Unifying means one parser that emits the
 * shared AST (node types here: char, seq, alt, rep, start, end) and both
 * consumers (ambiguity analysis, NFA simulation) reading it; the class model
 * ({ranges, sets, neg}) and the Unsupported contract would move with it.
 */

class Unsupported extends Error {}

const MAX_PATTERN = 200;
const MAX_COUNT = 1000;
const MAX_DEPTH = 8;
const SYNTAX = '^$\\.*+?()[]{}|/-';
const SIMPLE_ESCAPES = { n: 10, t: 9, r: 13, f: 12, v: 11 };
const hex = (s) => (/^[0-9a-fA-F]+$/.test(s) ? parseInt(s, 16) : NaN);

const no = (why) => { throw new Unsupported(why); };
const single = (code) => ({ ranges: [[code, code]], sets: [], neg: false });

/** A `\` escape starting at src[i] (the backslash). Returns {node, next, code?}. inClass changes \b and refuses \B. */
function readEscape(src, i, inClass) {
  const c = src[i + 1];
  if (c === undefined) no('dangling backslash');
  if ('dDwWsS'.includes(c)) return { set: c, next: i + 2 };
  if (c in SIMPLE_ESCAPES) return { code: SIMPLE_ESCAPES[c], next: i + 2 };
  if (c === '0') { if (/[0-9]/.test(src[i + 2] || '')) no('octal'); return { code: 0, next: i + 2 }; }
  if (c === 'b' && inClass) return { code: 8, next: i + 2 };
  if (c === 'x') { const v = hex(src.slice(i + 2, i + 4)); if (src.slice(i + 2, i + 4).length < 2 || Number.isNaN(v) || v >= 0x80) no('\\x'); return { code: v, next: i + 4 }; }
  if (c === 'u') { const v = hex(src.slice(i + 2, i + 6)); if (src.slice(i + 2, i + 6).length < 4 || Number.isNaN(v) || v >= 0x80) no('\\u'); return { code: v, next: i + 6 }; }
  if (SYNTAX.includes(c)) return { code: c.charCodeAt(0), next: i + 2 };
  return no(`escape \\${c}`);
}

/** One class member: a character code or a \d-style set. */
function classAtom(src, i) {
  if (src[i] === '\\') return readEscape(src, i, true);
  return { code: src.charCodeAt(i), next: i + 1 };
}

function parseClass(src, start) {
  let i = start + 1;
  const cls = { ranges: [], sets: [], neg: false };
  if (src[i] === '^') { cls.neg = true; i++; }
  while (i < src.length && src[i] !== ']') {
    const a = classAtom(src, i);
    i = a.next;
    if (src[i] === '-' && src[i + 1] !== undefined && src[i + 1] !== ']') {
      const b = classAtom(src, i + 1);
      if (a.set || b.set || a.code > b.code) no('class range');
      cls.ranges.push([a.code, b.code]);
      i = b.next;
      if (src[i] === '-' && src[i + 1] !== ']') no('ambiguous dash');
    } else if (a.set) cls.sets.push(a.set);
    else cls.ranges.push([a.code, a.code]);
  }
  if (src[i] !== ']') no('unterminated class');
  return { node: { t: 'char', cls }, next: i + 1 };
}

/** A quantifier at src[i]: {min, max, next} or null. */
function readQuantifier(src, i) {
  const c = src[i];
  let q = null;
  if (c === '*') q = { min: 0, max: Infinity, next: i + 1 };
  else if (c === '+') q = { min: 1, max: Infinity, next: i + 1 };
  else if (c === '?') q = { min: 0, max: 1, next: i + 1 };
  else if (c === '{') {
    let k = i + 1;
    const num = () => { const s = k; while (k < src.length && src[k] >= '0' && src[k] <= '9') k++; return k > s && k - s <= 4 ? Number(src.slice(s, k)) : NaN; };
    const lo = num();
    if (Number.isNaN(lo)) no('literal {');
    let hi = lo;
    if (src[k] === ',') { k++; hi = src[k] === '}' ? Infinity : num(); if (Number.isNaN(hi)) no('quantifier'); }
    if (src[k] !== '}' || lo > MAX_COUNT || (hi !== Infinity && (hi > MAX_COUNT || hi < lo))) no('quantifier');
    q = { min: lo, max: hi, next: k + 1 };
  }
  if (!q) return null;
  if (src[q.next] === '?') q.next++; // lazy: the same result for a yes/no test
  // A stacked quantifier (a**, a+*, a{2}{3}, a?*) is refused by parseAtom, which rejects a bare * + ? {.
  return q;
}

function parseAtom(src, i, depth) {
  const c = src[i];
  if (c === '^') return { node: { t: 'start' }, next: i + 1 };
  if (c === '$') return { node: { t: 'end' }, next: i + 1 };
  if (c === '.') return { node: { t: 'char', dot: true }, next: i + 1 };
  if (c === '[') return parseClass(src, i);
  if (c === '(') return parseGroup(src, i, depth);
  if (c === '\\') {
    const e = readEscape(src, i, false);
    const cls = e.set ? { ranges: [], sets: [e.set], neg: false } : single(e.code);
    return { node: { t: 'char', cls }, next: e.next };
  }
  if ('*+?{}])|'.includes(c)) return no(`unexpected ${c}`);
  return { node: { t: 'char', cls: single(src.codePointAt(i)) }, next: i + (src.codePointAt(i) > 0xffff ? 2 : 1) };
}

function parseGroup(src, i, depth) {
  if (depth >= MAX_DEPTH) no('nesting');
  let k = i + 1;
  if (src[k] === '?') { if (src[k + 1] !== ':') no('group kind'); k += 2; }
  const inner = parseAlt(src, k, depth + 1);
  if (src[inner.next] !== ')') no('unterminated group');
  return { node: inner.node, next: inner.next + 1 };
}

function parseSeq(src, i, depth) {
  const items = [];
  while (i < src.length && src[i] !== '|' && !(src[i] === ')' && depth > 0)) {
    const atom = parseAtom(src, i, depth);
    i = atom.next;
    const q = readQuantifier(src, i);
    if (q) {
      if (atom.node.t === 'start' || atom.node.t === 'end') no('quantified assertion');
      items.push({ t: 'rep', node: atom.node, min: q.min, max: q.max });
      i = q.next;
    } else items.push(atom.node);
  }
  return { node: { t: 'seq', items }, next: i };
}

function parseAlt(src, i, depth) {
  const alts = [];
  let cur = parseSeq(src, i, depth);
  alts.push(cur.node);
  while (src[cur.next] === '|') { cur = parseSeq(src, cur.next + 1, depth); alts.push(cur.node); }
  return { node: alts.length === 1 ? alts[0] : { t: 'alt', alts }, next: cur.next };
}

/**
 * @returns {{ast: object, flags: {i: boolean, s: boolean, u: boolean}}} or throws Unsupported
 */
function parseRegex(source, flagText = '') {
  if (typeof source !== 'string' || source.length === 0 || source.length > MAX_PATTERN) no('length');
  const flags = { i: false, s: false, u: false };
  for (const f of flagText) {
    if (f === 'g' || f === 'y') continue;
    if (f === 'i' || f === 's' || f === 'u') flags[f] = true;
    else no(`flag ${f}`);
  }
  for (let k = 0; k < source.length; k++) if (source.charCodeAt(k) >= 0x80) no('non-ASCII pattern');
  if (flags.i && flags.u) no('flags i+u');
  const out = parseAlt(source, 0, 0);
  if (out.next !== source.length) no('unconsumed input');
  return { ast: out.node, flags };
}

module.exports = { parseRegex, Unsupported, MAX_PATTERN };
