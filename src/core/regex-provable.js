'use strict';
/**
 * The redos analysis may report LESS than main's shape check only for a pattern made entirely of these tokens, which it
 * implements exactly in V8 and CPython (review 394152fe): LITERAL characters, a backslash before a syntax character,
 * \t \n \r, JS-only \d \w, non-negated classes of those and ASCII ranges, `(` `(?:` `)` `|`, `* + ? {n} {n,} {n,m}`
 * (lazy or not), `^` and `$`. Everything else (`.`, \s, \b, \c, \x, \u, \U, \p, lookarounds, ...) keeps main's finding.
 * They must also form a linear shape whatever the analysis says (review f12ff098): a prefix with no quantifier, then at
 * most one unnested group, last, minimum 0 or 1, each alternative ending in at most one quantified atom.
 */

const LITERAL = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 !"#%&\',-:;<=>@_`~/';
const SYNTAX = '.*+?()[]{}|^$\\/-';
const CONTROL = 'tnr';

/** The escape after a backslash, at `s[i]`: is it on the allowlist? */
const escapeAt = (s, i, python) => s[i] !== undefined && (SYNTAX.includes(s[i]) || CONTROL.includes(s[i]) || (!python && /[dw]/.test(s[i])));

/** A class body from `s[i]` (after `[`): the index after its `]`, or -1 when it holds anything outside the allowlist. */
function classEnd(s, i, python) {
  if (s[i] === '^' || s[i] === ']') return -1; // negated, or `[]` (empty in JS, a literal `]` in Python)
  const start = i;
  let prevPlain = false; // the previous item is a plain character, so it can open a range
  while (i < s.length && s[i] !== ']') {
    const c = s[i];
    if (c === '\\') {
      if (!escapeAt(s, i + 1, python)) return -1;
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

/** The shape above, one token at a time: `step(kind, min)` is false once the pattern leaves it. */
function shapeChecker() {
  let phase = 'prefix'; // then 'group', 'closed' (its quantifier may follow), 'end'
  let tail = false; // inside the group, this alternative already ended in a quantifier
  const step = (kind, min) => {
    if (phase === 'prefix') {
      if (kind === 'open') phase = 'group';
      return !['quant', 'alt', 'close'].includes(kind);
    }
    if (phase === 'group') {
      if (kind === 'close') phase = 'closed';
      if (kind === 'close' || kind === 'alt') { tail = false; return true; }
      if (tail || kind === 'open') return false;
      tail = kind === 'quant';
      return true;
    }
    if (phase !== 'closed' || kind !== 'quant' || min > 1) return false;
    phase = 'end';
    return true;
  };
  return { step, open: () => phase === 'group' };
}

/** Does `pattern` consist only of allowlisted tokens, in the linear shape? `python`: CPython's reading, else V8's. */
function provable(pattern, python) {
  const s = String(pattern);
  const { step, open } = shapeChecker();
  let atom = false; // the previous token can take a quantifier
  let quantified = false;
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === '\\') {
      if (!escapeAt(s, i + 1, python) || !step('atom')) return false;
      i += 2; atom = true; quantified = false; continue;
    }
    if (c === '[') {
      const end = classEnd(s, i + 1, python);
      if (end < 0 || !step('atom')) return false;
      i = end; atom = true; quantified = false; continue;
    }
    if (c === '(') {
      if (!step('open')) return false;
      if (s[i + 1] === '?') { if (s[i + 2] !== ':') return false; i += 3; } else i += 1;
      atom = false; quantified = false; continue;
    }
    if (c === ')') {
      if (!step('close')) return false;
      i += 1; atom = true; quantified = false; continue;
    }
    if (c === '|' || c === '^' || c === '$') {
      if (!step(c === '|' ? 'alt' : 'zero')) return false;
      i += 1; atom = false; quantified = false; continue;
    }
    if (c === '*' || c === '+' || c === '?' || c === '{') {
      if (c === '?' && quantified) { i += 1; quantified = false; atom = false; continue; } // lazy
      if (!atom) return false;
      if (c === '{') {
        let j = i + 1;
        while (j < s.length && s[j] >= '0' && s[j] <= '9') j += 1;
        if (j === i + 1 || !step('quant', Number(s.slice(i + 1, j)))) return false;
        if (s[j] === ',') { j += 1; while (j < s.length && s[j] >= '0' && s[j] <= '9') j += 1; }
        if (s[j] !== '}') return false;
        i = j + 1;
      } else if (!step('quant', c === '+' ? 1 : 0)) return false;
      else i += 1;
      atom = false; quantified = true; continue;
    }
    if (!LITERAL.includes(c) || !step('atom')) return false;
    i += 1; atom = true; quantified = false;
  }
  return !open(); // an unclosed group
}

module.exports = { provable };
