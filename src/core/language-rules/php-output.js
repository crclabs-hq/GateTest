'use strict';
/**
 * php:unescaped-super — a request-controlled superglobal whose VALUE can flow
 * into echo, print, printf or `<?=` output, anywhere in the expression (not
 * only `echo $_GET[`), including a heredoc being echoed.
 *
 * The rule fires on flow, not on mention. A superglobal does not count when
 * it is
 *   - wrapped by an escaper or numeric cast that applies to it
 *     (htmlspecialchars, esc_html, intval, (int) …),
 *   - the argument of a predicate or measure whose result is a boolean or a
 *     number (isset, empty, array_key_exists, in_array, is_*, count, strlen …),
 *   - an operand of a comparison or boolean operator (`$_GET['t'] == 'x'`),
 *   - or only in the CONDITION of a ternary (`isset($_GET['a']) ? 'yes' : ''`):
 *     what is echoed is then a branch, and a branch that holds a superglobal
 *     is judged on its own.
 * It still fires in an output branch, in `??` position, concatenated,
 * interpolated, or after a function that does not escape (trim, strip_tags,
 * sanitize_text_field, json_encode of the value itself).
 *
 * Runs on the MASKED line (strings blanked, interpolated code kept, see
 * literal-mask.js) with the RAW line beside it at the same offsets for the
 * `$_SERVER['KEY']` subscript, which the mask blanks.
 */

const OUTPUT_RE = /(?<![\w$>:\\])(?:echo|print|printf)\b|<\?=/g;
const SUPER_RE = /\$_(GET|POST|REQUEST|COOKIE|SERVER)\b/g;
// $_SERVER entries a visitor sets (headers, URL parts); SERVER_NAME etc. are the host's.
const SERVER_TAINTED_RE = /^\$_SERVER\[\s*['"]?(HTTP_\w+|REQUEST_URI|QUERY_STRING|PHP_SELF|PATH_INFO|PATH_TRANSLATED|ORIG_PATH_INFO|PHP_AUTH_USER|PHP_AUTH_PW|PHP_AUTH_DIGEST)\b/;
// A call whose result cannot carry markup when it wraps the value.
const SAFE_CALLS = new Set([
  'htmlspecialchars', 'htmlentities', 'esc_html', 'esc_attr', 'esc_url', 'esc_textarea',
  'wp_kses', 'wp_kses_post', 'intval', 'floatval', 'absint', 'urlencode', 'rawurlencode',
]);
// A call that answers a boolean or a number about the value: the value itself goes no further.
const PREDICATE_CALLS = new Set([
  'isset', 'empty', 'array_key_exists', 'key_exists', 'in_array', 'count', 'sizeof',
  'strlen', 'mb_strlen', 'defined',
]);
const PREDICATE_PREFIXES = ['is_', 'ctype_'];
const SAFE_CAST_RE = /\(\s*(?:int|integer|float|double|bool|boolean)\s*\)\s*$/;
// An operator whose result is a boolean: `==`, `!=`, `===`, `!==`, `<>`, `<`, `>`, `<=`, `>=`, `&&`, `||`, `!` (never `=>` or `->`).
const BOOL_BEFORE_RE = /(?:[!=]==?|<>|<=|>=|(?<![-=])[<>]|&&|\|\||!|\band|\bor)\s*$/;
const BOOL_AFTER_RE = /^\s*(?:[!=]==?|<>|<=|>=|(?<![-=])[<>]|&&|\|\||\band\b|\bor\b)/;
const REGION_CAP = 4000; // a statement longer than this is not followed (keeps a hostile line linear)

function isPredicate(fn) {
  return PREDICATE_CALLS.has(fn) || PREDICATE_PREFIXES.some((p) => fn.startsWith(p));
}

/** Is the superglobal at `at` inside the parens of a call that escapes it or only measures it? */
function isInsideSafeCall(masked, stmtStart, at) {
  let depth = 0;
  for (let k = at - 1; k >= stmtStart; k -= 1) {
    if (masked[k] === ')') depth += 1;
    else if (masked[k] === '(') {
      if (depth > 0) { depth -= 1; continue; }
      const fn = /([A-Za-z_]\w*)\s*$/.exec(masked.slice(Math.max(stmtStart, k - 60), k));
      const name = fn ? fn[1].toLowerCase() : '';
      if (SAFE_CALLS.has(name) || isPredicate(name)) return true;
    }
  }
  return false;
}

/** Index just past `$_GET['a']['b']` (the superglobal and its subscripts). */
function occurrenceEnd(masked, from) {
  let k = from;
  for (;;) {
    const m = /^\s*\[[^\]\n]{0,200}\]/.exec(masked.slice(k, k + 220));
    if (!m) return k;
    k += m[0].length;
  }
}

/** Is the value only the CONDITION of a ternary that follows it (`cond ? a : b`)? */
function isTernaryCondition(masked, from, end) {
  let depth = 0;
  for (let k = from; k < end; k += 1) {
    const c = masked[k];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (c === ',' || c === '.' || c === ';' || c === ':') return false;
    else if (c === '?' && depth <= 0) return masked[k + 1] !== '?' && masked[k + 1] !== ':' && masked[k - 1] !== '?';
  }
  return false;
}

/** Can the value at `at` (a superglobal ending at `to`) reach the output? */
function valueFlows(masked, stmtStart, at, to, end) {
  const before = masked.slice(stmtStart, at);
  if (SAFE_CAST_RE.test(before) || BOOL_BEFORE_RE.test(before)) return false;
  if (BOOL_AFTER_RE.test(masked.slice(to, to + 12))) return false;
  if (isInsideSafeCall(masked, stmtStart, at)) return false;
  return !isTernaryCondition(masked, to, end);
}

/** Where the output statement that starts at `from` ends: `;`, `?>`, the line end or the cap. */
function statementEnd(masked, from) {
  const limit = Math.min(masked.length, from + REGION_CAP);
  const semi = masked.indexOf(';', from);
  const close = masked.indexOf('?>', from);
  return Math.min(...[semi, close, limit].filter((x) => x !== -1 && x <= limit));
}

/** Does any superglobal in masked[start, end) reach the output? `raw` shares the offsets. */
function regionFlows(masked, raw, start, end) {
  SUPER_RE.lastIndex = start;
  for (let s = SUPER_RE.exec(masked); s && s.index < end; s = SUPER_RE.exec(masked)) {
    if (s[1] === 'SERVER' && !SERVER_TAINTED_RE.test(raw.slice(s.index, s.index + 120))) continue;
    if (valueFlows(masked, start, s.index, occurrenceEnd(masked, s.index + s[0].length), end)) return true;
  }
  return false;
}

/** The line opening the echoed heredoc that line `index` sits inside, or -1 (not inside one / not echoed). */
function echoedHeredocOpener(ctx) {
  const floor = Math.max(0, ctx.index - 400);
  for (let k = ctx.index - 1; k >= floor; k -= 1) {
    const open = /<<<[ \t]*"?([A-Za-z_]\w*)"?[ \t]*$/.exec(ctx.rawLines[k].replace(/\r$/, ''));
    if (open) {
      const closed = ctx.rawLines.slice(k + 1, ctx.index).some((l) => new RegExp(`^[ \\t]*${open[1]}\\b`).test(l));
      return closed ? -1 : (/(?<![\w$>:\\])(?:echo|print)\b|<\?=/.test(ctx.maskedLines[k].slice(0, ctx.maskedLines[k].indexOf('<<<'))) ? k : -1);
    }
  }
  return -1;
}

/** detect(ctx): does an output statement on this line (or an echoed heredoc body line) carry an unescaped request value? */
function detectUnescapedSuper(ctx) {
  const { masked, raw } = ctx;
  OUTPUT_RE.lastIndex = 0;
  for (let out = OUTPUT_RE.exec(masked); out; out = OUTPUT_RE.exec(masked)) {
    const start = out.index + out[0].length;
    if (regionFlows(masked, raw, start, statementEnd(masked, start))) return true;
    OUTPUT_RE.lastIndex = Math.max(OUTPUT_RE.lastIndex, start);
  }
  return /\$_(?:GET|POST|REQUEST|COOKIE|SERVER)\b/.test(masked)
    && echoedHeredocOpener(ctx) !== -1
    && regionFlows(masked, raw, 0, masked.length);
}

module.exports = { detectUnescapedSuper };
