'use strict';
/**
 * Static admission for a regex literal taken from a SCANNED repository.
 *
 * The scanner examines such a pattern by running it on a few short strings
 * (src/core/guard-proofs.js regexGuards). V8 cannot time out a synchronous
 * regex, so a hostile `^(a+)+$` in a customer's repo would hang the hosted
 * scanner. Nothing is executed unless this check has shown the pattern cheap:
 * a small LINEAR tokenizer (escapes, classes, groups, quantifiers) admits only
 * patterns whose worst case on a probe of about twenty characters is a few
 * thousand steps:
 *   - at most MAX_LENGTH characters;
 *   - NO quantified group (`(...)*`, `(...)+`, `(...)?`, `(...){n,m}`);
 *   - no back-reference, no lookaround, no other `(?` construct but `(?:` and
 *     a named group;
 *   - at most MAX_UNBOUNDED unbounded-or-large quantifiers in total (`*`, `+`,
 *     `{n,}`, and `{n}` / `{n,m}` with a bound above SMALL_BOUND);
 *   - no counted quantifier with a bound above MAX_BOUND.
 * Top-level and in-group alternation is fine.
 */

const MAX_LENGTH = 120;
const MAX_UNBOUNDED = 3;
const SMALL_BOUND = 16;
const MAX_BOUND = 64;

/** Index just past the atom starting at `i`, plus whether it closed a group; -1 when malformed or forbidden. */
function readAtom(src, i, stack) {
  const c = src[i];
  if (c === '\\') {
    if (i + 1 >= src.length || /[1-9k]/.test(src[i + 1])) return null; // back-reference
    return { next: i + 2, group: false };
  }
  if (c === '[') {
    let k = i + 1;
    if (src[k] === '^') k++;
    if (src[k] === ']') k++;
    while (k < src.length && src[k] !== ']') k += src[k] === '\\' ? 2 : 1;
    return k >= src.length ? null : { next: k + 1, group: false };
  }
  if (c === '(') {
    if (src[i + 1] !== '?') { stack.push(1); return { next: i + 1, group: false, open: true }; }
    if (src[i + 2] === ':') { stack.push(1); return { next: i + 3, group: false, open: true }; }
    if (src[i + 2] === '<' && src[i + 3] !== '=' && src[i + 3] !== '!') {
      const end = src.indexOf('>', i);
      if (end === -1) return null;
      stack.push(1);
      return { next: end + 1, group: false, open: true };
    }
    return null; // lookaround or anything else
  }
  if (c === ')') {
    if (stack.length === 0) return null;
    stack.pop();
    return { next: i + 1, group: true };
  }
  return { next: i + 1, group: false };
}

/** The quantifier at `i`: {len, unbounded, over} or null when there is none. */
function readQuantifier(src, i) {
  const c = src[i];
  if (c === '*' || c === '+') return { len: 1, unbounded: 1, over: false };
  if (c === '?') return { len: 1, unbounded: 0, over: false };
  if (c !== '{') return null;
  const m = /^\{(\d+)(?:(,)(\d*))?\}/.exec(src.slice(i, i + 16));
  if (!m) return null; // a literal brace
  const lo = Number(m[1]);
  const hi = m[2] ? (m[3] === '' ? Infinity : Number(m[3])) : lo;
  const top = hi === Infinity ? Infinity : hi;
  return { len: m[0].length, unbounded: top === Infinity || top > SMALL_BOUND ? 1 : 0, over: top !== Infinity && top > MAX_BOUND || lo > MAX_BOUND };
}

/**
 * @param {string} source a regex literal's source (between the slashes)
 * @returns {boolean} true only if the pattern is shown cheap enough to execute
 */
function regexAdmissible(source) {
  if (typeof source !== 'string' || source.length === 0 || source.length > MAX_LENGTH) return false;
  const stack = [];
  let unbounded = 0;
  let i = 0;
  while (i < source.length) {
    const atom = readAtom(source, i, stack);
    if (!atom) return false;
    i = atom.next;
    if (atom.open) continue;
    const q = readQuantifier(source, i);
    if (!q) continue;
    if (atom.group || q.over) return false; // a quantified group is where backtracking explodes
    unbounded += q.unbounded;
    i += q.len;
    if (source[i] === '?') i++; // lazy
    if (unbounded > MAX_UNBOUNDED) return false;
  }
  return stack.length === 0;
}

module.exports = { regexAdmissible, MAX_LENGTH, MAX_UNBOUNDED, SMALL_BOUND, MAX_BOUND };
