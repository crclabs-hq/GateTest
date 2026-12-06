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
  'htmlspecialchars', 'htmlentities', 'html_escape', 'esc_html', 'esc_attr', 'esc_url', 'esc_textarea',
  'wp_kses', 'wp_kses_post', 'intval', 'floatval', 'absint', 'urlencode', 'rawurlencode',
  'strtotime', 'number_format', 'round', 'floor', 'ceil', 'abs', 'ord', 'crc32', 'md5', 'sha1',
]);
// A call that answers a boolean or a number about the value: the value itself goes no further.
const PREDICATE_CALLS = new Set([
  'isset', 'empty', 'array_key_exists', 'key_exists', 'in_array', 'count', 'sizeof',
  'strlen', 'mb_strlen', 'defined',
]);
const PREDICATE_PREFIXES = ['is_', 'ctype_'];
const NON_PASSTHROUGH_CALLS = new Set([
  'mysql_query', 'mysqli_query', 'pg_query', 'sqlite_query',
  'file_get_contents', 'readfile', 'file',
]);
const SAFE_CAST_RE = /\(\s*(?:int|integer|float|double|bool|boolean)\s*\)\s*$/;
// An operator whose result is a boolean: `==`, `!=`, `===`, `!==`, `<>`, `<`, `>`, `<=`, `>=`, `&&`, `||`, `!` (never `=>` or `->`).
const BOOL_BEFORE_RE = /(?:[!=]==?|<>|<=|>=|(?<![-=])[<>]|&&|\|\||!|\band|\bor)\s*$/;
const BOOL_AFTER_RE = /^\s*(?:[!=]==?|<>|<=|>=|(?<![-=])[<>]|&&|\|\||\band\b|\bor\b)/;
// PHP arithmetic operators (`+`, `-`, `*`, `/`, `%`, `**`) coerce operands to int/float,
// so `echo $_GET['offset'] + 6` cannot output HTML markup (string concat is `.`, never `+`).
const ARITH_BEFORE_RE = /(?:\*\*|(?<![/*+-])[+\-*/%])\s*$/;
const ARITH_AFTER_RE = /^\s*(?:\*\*|[+\-*/%](?![>/*=]))/;
const REGION_CAP = 4000; // a statement longer than this is not followed (keeps a hostile line linear)

function isPredicate(fn) {
  return PREDICATE_CALLS.has(fn) || PREDICATE_PREFIXES.some((p) => fn.startsWith(p));
}

/** Is the superglobal at `at` used as a lookup key inside `$arr[...]` (not an array literal `[...]`)? */
function isArraySubscriptKey(masked, stmtStart, at) {
  let depth = 0;
  for (let k = at - 1; k >= stmtStart; k -= 1) {
    if (masked[k] === ']') depth += 1;
    else if (masked[k] === '[') {
      if (depth > 0) { depth -= 1; continue; }
      let p = k - 1;
      while (p >= stmtStart && /\s/.test(masked[p])) p -= 1;
      if (p >= stmtStart && /[\w)\]]/.test(masked[p])) {
        const kw = /\b(echo|print|return|case|yield)\s*$/.exec(masked.slice(Math.max(stmtStart, p - 12), p + 1));
        if (!kw) return true;
      }
      return false;
    }
  }
  return false;
}

/** Is the superglobal at `at` inside the parens of a call that escapes it or only measures it? */
function isInsideSafeCall(masked, stmtStart, at) {
  let depth = 0;
  for (let k = at - 1; k >= stmtStart; k -= 1) {
    if (masked[k] === ')') depth += 1;
    else if (masked[k] === '(') {
      if (depth > 0) { depth -= 1; continue; }
      const slice = masked.slice(Math.max(stmtStart, k - 60), k);
      const fn = /(->|\?->|::)?\s*([A-Za-z_]\w*)\s*$/.exec(slice);
      if (fn && fn[1]) return true; // object/static method call (`$repo->getById($_POST['id'])`)
      const name = fn ? fn[2].toLowerCase() : '';
      if (SAFE_CALLS.has(name) || NON_PASSTHROUGH_CALLS.has(name) || isPredicate(name)) return true;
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

// ── Ternary structure ────────────────────────────────────────────────────
// The output expression is parsed, not scanned: brackets are matched, each
// bracket level is split at its top-level commas, and in each part the first
// top-level `?` and its matching `:` are found (nested ternaries included). The
// CONDITION of a ternary yields a boolean whatever functions or punctuation
// surround the superglobal in it, so those ranges never carry a value. The
// short ternary `?:` and `??` output their left operand and are not ternaries here.

/** Opener index → closer index for every bracket pair in masked[start, end). */
function matchBrackets(masked, start, end) {
  const close = new Map();
  const stack = [];
  for (let k = start; k < end; k += 1) {
    const c = masked[k];
    if (c === '(' || c === '[' || c === '{') stack.push(k);
    else if ((c === ')' || c === ']' || c === '}') && stack.length) close.set(stack.pop(), k);
  }
  return close;
}

/** What starts at `k`: a ternary '?' or ':' at this level, or null. Advances over `??`, `?:`, `?->`, `::`. */
function operatorAt(masked, k) {
  const c = masked[k];
  const next = masked[k + 1];
  if (c === '?') {
    if (next === '?' || next === ':') return { skip: 2 };
    if (next === '-' && masked[k + 2] === '>') return { skip: 3 };
    return { op: '?', skip: 1 };
  }
  if (c === ':') return next === ':' ? { skip: 2 } : { op: ':', skip: 1 };
  return null;
}

/** Index of the next top-level ternary operator `want` at or after `from` (nested ternaries counted), or -1. */
function nextOperator(t, from, b, want) {
  let nest = 0;
  for (let k = from; k < b;) {
    const closer = t.close.get(k);
    if (closer !== undefined) { k = closer + 1; continue; }
    const o = operatorAt(t.masked, k);
    if (!o) { k += 1; continue; }
    if (o.op === '?' && want === ':') nest += 1;
    else if (o.op === want && nest === 0) return k;
    else if (o.op === ':' && want === ':') nest -= 1;
    k += o.skip;
  }
  return -1;
}

/** Walk one expression part: record ternary conditions, then descend into its bracket groups. */
function walkPart(t, a, b) {
  const q = nextOperator(t, a, b, '?');
  if (q !== -1) {
    t.conds.push([a, q]);
    const m = nextOperator(t, q + 1, b, ':');
    if (m === -1) { walkPart(t, q + 1, b); return; }
    walkPart(t, q + 1, m);
    walkPart(t, m + 1, b);
    return;
  }
  for (let k = a; k < b; k += 1) {
    const closer = t.close.get(k);
    if (closer !== undefined && closer < b) { walkRange(t, k + 1, closer); k = closer; }
  }
}

/** Split [a, b) at its top-level commas and walk each part. */
function walkRange(t, a, b) {
  let from = a;
  for (let k = a; k < b; k += 1) {
    const closer = t.close.get(k);
    if (closer !== undefined) { k = closer; continue; }
    if (t.masked[k] === ',') { walkPart(t, from, k); from = k + 1; }
  }
  walkPart(t, from, b);
}

/** The [from, to) ranges of masked[start, end) that are ternary conditions. */
function conditionRanges(masked, start, end) {
  const t = { masked, close: matchBrackets(masked, start, end), conds: [] };
  walkRange(t, start, end);
  return t.conds;
}

/** Can the value at `at` (a superglobal ending at `to`) reach the output? */
function valueFlows(masked, stmtStart, at, to, conds) {
  if (conds.some(([a, b]) => at >= a && at < b)) return false;
  const before = masked.slice(stmtStart, at);
  if (SAFE_CAST_RE.test(before) || BOOL_BEFORE_RE.test(before) || ARITH_BEFORE_RE.test(before)) return false;
  const after = masked.slice(to, to + 12);
  if (BOOL_AFTER_RE.test(after) || ARITH_AFTER_RE.test(after)) return false;
  if (isArraySubscriptKey(masked, stmtStart, at)) return false;
  return !isInsideSafeCall(masked, stmtStart, at);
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
  const conds = conditionRanges(masked, start, end);
  SUPER_RE.lastIndex = start;
  for (let s = SUPER_RE.exec(masked); s && s.index < end; s = SUPER_RE.exec(masked)) {
    if (s[1] === 'SERVER' && !SERVER_TAINTED_RE.test(raw.slice(s.index, s.index + 120))) continue;
    if (valueFlows(masked, start, s.index, occurrenceEnd(masked, s.index + s[0].length), conds)) return true;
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
