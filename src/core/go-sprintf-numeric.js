'use strict';

/**
 * Is a `fmt.Sprintf(format, args...)` call numeric-only? True when the format
 * is a string literal whose every verb is an integer or float verb and every
 * matching argument is provably numeric: an int/float literal, a `len()` or
 * `cap()` call, or a name declared with an integer type earlier in the same
 * function. Such a call cannot carry SQL text, so building a query from it is
 * not injection. Anything unproven (`%s`, `%v`, `%q`, `%*d`, `%[1]d`, an
 * unknown or `interface{}` argument, a verb/argument count mismatch) is NOT
 * numeric-only and the caller keeps reporting it.
 *
 * Token-based, no regex over source: `tokens` and `pairs` come from the Go
 * lexer in go-ast-prover.js.
 */

const NUMERIC_VERBS = new Set(['d', 'x', 'X', 'o', 'b', 'f', 'F', 'g', 'G', 'e', 'E']);
const INT_TYPES = new Set(['int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr']);
const SCAN_BACK = 600;

/** The verb letters of a format string, or null when one cannot be matched to an argument by position. */
function formatVerbs(format) {
  const verbs = [];
  for (let i = 0; i < format.length; i += 1) {
    if (format[i] !== '%') continue;
    let j = i + 1;
    while (j < format.length && '+-# 0123456789.'.includes(format[j])) j += 1;
    if (j >= format.length || format[j] === '*' || format[j] === '[') return null;
    if (format[j] === '%' && j === i + 1) { i = j; continue; }
    verbs.push(format[j]);
    i = j;
  }
  return verbs;
}

/**
 * Was `name` declared as an integer in the function around token `at`? The
 * NEAREST declaration decides and the scan never continues past it: an inner
 * `n := s` shadows an outer `var n int`. Plain assignments keep the declared
 * type, so they are skipped; a name in a declaration list is not provable.
 */
function declaredInt(tokens, at, name) {
  const lo = Math.max(0, at - SCAN_BACK);
  for (let k = at - 1; k >= lo; k -= 1) {
    const t = tokens[k];
    if (t.type === 'ident' && t.value === 'func') return false;
    if (t.type !== 'ident' || t.value !== name) continue;
    const prev = tokens[k - 1];
    const next = tokens[k + 1];
    if (prev && prev.type === 'ident' && prev.value === 'var') return Boolean(next && next.type === 'ident' && INT_TYPES.has(next.value));
    if (next && next.value === ':=') return Boolean(tokens[k + 2] && tokens[k + 2].type === 'number' && !/[.eEpP]/.test(tokens[k + 2].value.replace(/^0[xX]/, '')));
    if (next && next.value === ',') return false;
  }
  return false;
}

function argIsNumeric(tokens, pairs, [a, b], at) {
  if (b - a === 1) {
    const t = tokens[a];
    return t.type === 'number' || (t.type === 'ident' && declaredInt(tokens, at, t.value));
  }
  const t = tokens[a];
  return b - a >= 3 && t.type === 'ident' && (t.value === 'len' || t.value === 'cap')
    && tokens[a + 1].value === '(' && pairs[a + 1] === b - 1;
}

/** `open` is the index of the `(` after `Sprintf`; `split(start, end)` is the caller's top-level comma split. */
function sprintfNumericOnly(tokens, pairs, open, split) {
  const close = pairs[open];
  if (close <= open) return false;
  const parts = split(open + 1, close).map(([s, e]) => {
    let a = s; let b = e;
    while (a < b && tokens[a].type === 'newline') a += 1;
    while (b > a && tokens[b - 1].type === 'newline') b -= 1;
    return [a, b];
  });
  if (parts.length < 2 || parts[0][1] - parts[0][0] !== 1 || tokens[parts[0][0]].type !== 'string') return false;
  const verbs = formatVerbs(tokens[parts[0][0]].value);
  if (!verbs || verbs.length === 0 || verbs.length !== parts.length - 1) return false;
  return verbs.every((v, n) => NUMERIC_VERBS.has(v) && argIsNumeric(tokens, pairs, parts[n + 1], open));
}

module.exports = { sprintfNumericOnly, formatVerbs };
