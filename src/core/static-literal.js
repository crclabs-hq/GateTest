'use strict';
/**
 * One definition of "this expression is a single fixed string" and "this
 * `eval(...)` call can only ever run text the author wrote".
 *
 * `inner-html-safety.js` carried a private STATIC_LITERAL; the `eval()` rule
 * in two modules (security, codeQuality via config.js) needed the same
 * answer, and so did the SQL-splice proof in `inert-binding.js`. A second
 * private copy drifts (Doctrine §4), so the shape lives here.
 *
 * Conservative by construction: anything that is not provably one literal —
 * a concatenation, a template hole, a trailing argument — is NOT static, and
 * the finding it would have cleared stands.
 */

// '…' | "…" | `…` with no `${` hole. The backtick branch lets a `$` through
// only when it is not the start of a hole.
const STATIC_LITERAL = /^'(?:[^'\\]|\\.)*'$|^"(?:[^"\\]|\\.)*"$|^`(?:[^`\\$]|\\.|\$(?!\{))*`$/;

const LITERAL_BODY = '\'(?:[^\'\\\\]|\\\\.)*\'|"(?:[^"\\\\]|\\\\.)*"|`(?:[^`\\\\$]|\\\\.|\\$(?!\\{))*`';
// `eval` as its own identifier (a `.` before it is deliberately allowed —
// `window.eval(...)` is still an eval), then ONE static literal, then `)`.
const FIXED_EVAL_RE = new RegExp(`(?<![\\w$])eval\\s*\\(\\s*(?:${LITERAL_BODY})\\s*\\)`, 'g');
const ANY_EVAL_RE = /(?<![\w$])eval\s*\(/g;

/** True when `text` (trimmed) is exactly one static string literal. */
function isStaticLiteral(text) {
  return typeof text === 'string' && STATIC_LITERAL.test(text.trim());
}

/**
 * True when the line has at least one `eval(` call and EVERY one of them
 * takes a single fixed string literal — `eval("require('crypto')")`, the
 * vendored-bundle idiom for hiding a `require` from bundlers. The argument is
 * decided by the author at write time; no input reaches it. `eval(code)`,
 * `eval("a" + x)` and `eval(\`${x}\`)` are not, and a line mixing a fixed and
 * a dynamic call is not (the counts differ). Counted on the raw line, so an
 * `eval(` spelled inside some other string only ever makes the line LESS
 * likely to qualify.
 */
function everyEvalIsFixedLiteral(line) {
  if (typeof line !== 'string') return false;
  const all = line.match(ANY_EVAL_RE);
  if (!all) return false;
  const fixed = line.match(FIXED_EVAL_RE);
  return Boolean(fixed) && fixed.length === all.length;
}

module.exports = { STATIC_LITERAL, isStaticLiteral, everyEvalIsFixedLiteral };
