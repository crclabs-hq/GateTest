'use strict';
/**
 * php:unescaped-super — a request-controlled superglobal reaching echo, print,
 * printf or `<?=` anywhere in the expression, not only as the first operand.
 * Until 2026-11-13 the rule read `echo $_GET[` and missed
 * `echo '<p>' . $_GET['name']`, the shape real templates take.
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
const SAFE_CAST_RE = /\(\s*(?:int|integer|float|double|bool|boolean)\s*\)\s*$/;

/** Is the superglobal at `at` wrapped by a safe call or numeric cast that applies to it? */
function isEscaped(masked, stmtStart, at) {
  if (SAFE_CAST_RE.test(masked.slice(stmtStart, at))) return true;
  let depth = 0;
  for (let k = at - 1; k >= stmtStart; k -= 1) {
    if (masked[k] === ')') depth += 1;
    else if (masked[k] === '(') {
      if (depth > 0) { depth -= 1; continue; }
      const fn = /([A-Za-z_]\w*)\s*$/.exec(masked.slice(stmtStart, k));
      if (fn && SAFE_CALLS.has(fn[1].toLowerCase())) return true;
    }
  }
  return false;
}

/** Where the output statement that starts at `from` ends: `;`, `?>` or the line end. */
function statementEnd(masked, from) {
  const semi = masked.indexOf(';', from);
  const close = masked.indexOf('?>', from);
  return Math.min(...[semi, close, masked.length].filter((x) => x !== -1));
}

/** detect(ctx): does an output statement on this line carry an unescaped request value? */
function detectUnescapedSuper(ctx) {
  const { masked, raw } = ctx;
  OUTPUT_RE.lastIndex = 0;
  for (let out = OUTPUT_RE.exec(masked); out; out = OUTPUT_RE.exec(masked)) {
    const start = out.index + out[0].length;
    const end = statementEnd(masked, start);
    const region = masked.slice(start, end);
    SUPER_RE.lastIndex = 0;
    for (let s = SUPER_RE.exec(region); s; s = SUPER_RE.exec(region)) {
      const at = start + s.index;
      if (s[1] === 'SERVER' && !SERVER_TAINTED_RE.test(raw.slice(at))) continue;
      if (!isEscaped(masked, start, at)) return true;
    }
  }
  return false;
}

module.exports = { detectUnescapedSuper };
