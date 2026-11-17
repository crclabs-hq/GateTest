'use strict';
/**
 * The allowlist behind every redos finding the analysis drops (review 394152fe, the lead's rule of 2026-11-18): the
 * ambiguity analysis may report LESS than main's shape check only for a pattern made entirely of tokens it implements
 * exactly in both V8 and CPython. Anything else, however harmless it looks, keeps main's finding.
 *
 * Allowed: ASCII letters, digits and the punctuation in LITERAL; a backslash before a syntax character; \t \n \r; \d and
 * \w in JS only (ASCII there; Unicode in Python); a class that is not negated, of those characters, escapes and ASCII
 * ranges; groups `(` and `(?:`; `|`; `*` `+` `?` `{n}` `{n,}` `{n,m}`, each optionally lazy; `^` and `$` (the caller
 * admits no `m` flag). Not allowed, among others: `.`, \s, \b, \c, \x, \u, \U, \N, \p, back-references, lookarounds,
 * named groups, inline flags, negated classes, non-ASCII characters, possessive quantifiers, a `{` that is not a quantifier.
 */

const LITERAL = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 !"#%&\',-:;<=>@_`~/';
const SYNTAX = '.*+?()[]{}|^$\\/-';
const CONTROL = 'tnr';

/** The escape after a backslash, at `s[i]`: is it on the allowlist? */
function escapeAt(s, i, python) {
  const c = s[i];
  const ok = c !== undefined && (SYNTAX.includes(c) || CONTROL.includes(c) || (!python && (c === 'd' || c === 'w')));
  return { ok };
}

/** A class body from `s[i]` (after `[`): the index after its `]`, or -1 when it holds anything outside the allowlist. */
function classEnd(s, i, python) {
  if (s[i] === '^' || s[i] === ']') return -1; // negated, or `[]` (empty in JS, a literal `]` in Python)
  const start = i;
  let prevPlain = false; // the previous item is a plain character, so it can open a range
  while (i < s.length && s[i] !== ']') {
    const c = s[i];
    if (c === '\\') {
      if (!escapeAt(s, i + 1, python).ok) return -1;
      i += 2; prevPlain = false; continue;
    }
    if (c === '-' && i !== start && s[i + 1] !== ']') {
      // a range between two plain ASCII characters, in order; any other `-` inside the class is not allowed
      const hi = s[i + 1];
      if (!prevPlain || hi === undefined || hi === '-' || !LITERAL.includes(hi) || hi.charCodeAt(0) < s.charCodeAt(i - 1)) return -1;
      i += 2; prevPlain = false; continue;
    }
    if (c === '[' || !LITERAL.includes(c)) return -1; // `[` opens a nested class under /v, and is a FutureWarning in Python
    i += 1; prevPlain = true;
  }
  return s[i] === ']' ? i + 1 : -1;
}

/** Does `pattern` consist only of allowlisted tokens? `python`: CPython's reading, else V8's (flags checked by the caller). */
function provable(pattern, python) {
  const s = String(pattern);
  let depth = 0;
  let atom = false; // the previous token can take a quantifier
  let quantified = false;
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === '\\') {
      if (!escapeAt(s, i + 1, python).ok) return false;
      i += 2; atom = true; quantified = false; continue;
    }
    if (c === '[') {
      const end = classEnd(s, i + 1, python);
      if (end < 0) return false;
      i = end; atom = true; quantified = false; continue;
    }
    if (c === '(') {
      if (s[i + 1] === '?') { if (s[i + 2] !== ':') return false; i += 3; } else i += 1;
      depth += 1; atom = false; quantified = false; continue;
    }
    if (c === ')') {
      if (depth === 0) return false;
      depth -= 1; i += 1; atom = true; quantified = false; continue;
    }
    if (c === '|' || c === '^' || c === '$') { i += 1; atom = false; quantified = false; continue; }
    if (c === '*' || c === '+' || c === '?' || c === '{') {
      if (c === '?' && quantified) { i += 1; quantified = false; atom = false; continue; } // lazy
      if (!atom) return false;
      if (c === '{') {
        let j = i + 1;
        while (j < s.length && s[j] >= '0' && s[j] <= '9') j += 1;
        if (j === i + 1) return false;
        if (s[j] === ',') { j += 1; while (j < s.length && s[j] >= '0' && s[j] <= '9') j += 1; }
        if (s[j] !== '}') return false;
        i = j + 1;
      } else i += 1;
      atom = false; quantified = true; continue;
    }
    if (!LITERAL.includes(c)) return false;
    i += 1; atom = true; quantified = false;
  }
  return depth === 0;
}

module.exports = { provable };
