'use strict';

/**
 * WordPress `wp-php:xss-echo` prover and the assignment tracker it shares with the
 * unauth-state-mutation prover (`ast-php-wp-xss.js`). Split out of `ast-php-wp-rules.js`.
 */

const {
  SUPERGLOBALS,
  findMatchingDelim,
  splitTopLevelArgs,
  scanExprEnd,
  exprTaintSource,
  isBooleanComparisonExpr,
} = require('./ast-php-taint');

const XSS_SANITIZERS = new Set([
  'esc_html', 'esc_html__', 'esc_html_e', 'esc_html_x',
  'esc_attr', 'esc_attr__', 'esc_attr_e', 'esc_attr_x',
  'esc_url', 'esc_js', 'esc_textarea', 'esc_xml',
  'wp_kses', 'wp_kses_post', 'wp_kses_data', 'wp_kses_one_allowed_html',
  'sanitize_key', 'sanitize_title', 'sanitize_html_class',
  'sanitize_email', 'sanitize_file_name',
  'wp_json_encode', 'urlencode', 'rawurlencode',
  'intval', 'absint', 'floatval', 'boolval', 'count', 'strlen',
  'number_format', 'number_format_i18n', 'json_encode', 'md5', 'sha1', 'hash',
  'base64_encode', 'checked', 'selected', 'disabled', 'readonly',
  'wp_nonce_field', 'wp_referer_field', 'date_i18n', 'get_permalink',
  // wp_nonce_url() returns esc_html( add_query_arg(...) ); wp_create_nonce() returns a short alphanumeric token.
  'wp_nonce_url', 'wp_create_nonce', 'sanitize_hex_color', 'sanitize_hex_color_no_hash',
]);

const LITERAL_WORDS = new Set(['true', 'false', 'null']);
const LITERAL_PUNCT = new Set(['.', '(', ')', '[', ']', ',', '-']);

function trackAssignment(tokens, i, tainted, taintReturningFns, opts) {
  const t = tokens[i];
  if (t.type === 'var' && !SUPERGLOBALS.has(t.value) && tokens[i + 1] && tokens[i + 1].value === '[') {
    const closeBr = findMatchingDelim(tokens, i + 1, '[', ']');
    const op = tokens[closeBr + 1] && tokens[closeBr + 1].value;
    if (op === '=' || op === '.=' || op === '??=') {
      const end = scanExprEnd(tokens, closeBr + 2);
      const src = exprTaintSource(tokens.slice(closeBr + 2, end), tainted, taintReturningFns, opts);
      if (src) tainted.set(t.value, src);
    }
    return true;
  }
  if (
    t.type === 'var' && !SUPERGLOBALS.has(t.value)
    && tokens[i + 1]
    && (tokens[i + 1].value === '=' || tokens[i + 1].value === '.=' || tokens[i + 1].value === '??=')
  ) {
    const end = scanExprEnd(tokens, i + 2);
    const rhs = tokens.slice(i + 2, end);
    const src = isBooleanComparisonExpr(rhs)
      ? null
      : exprTaintSource(rhs, tainted, taintReturningFns, opts);
    if (src) tainted.set(t.value, src);
    else if (tokens[i + 1].value === '=') tainted.delete(t.value);
    return true;
  }
  return false;
}

function scanEchoEnd(tokens, startIdx) {
  let end = startIdx;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  while (end < tokens.length) {
    if (tokens[end].type === 'close_tag') break;
    const v = tokens[end].value;
    if (v === '(') paren += 1;
    else if (v === ')') { if (paren === 0) break; paren -= 1; }
    else if (v === '[') bracket += 1;
    else if (v === ']') { if (bracket === 0) break; bracket -= 1; }
    else if (v === '{') brace += 1;
    else if (v === '}') { if (brace === 0) break; brace -= 1; }
    else if (v === ';' && paren === 0 && bracket === 0 && brace === 0) break;
    end += 1;
  }
  return end;
}

function isLiteralExpr(expr) {
  return expr.length > 0 && expr.every((x, k) => (
    (x.type === 'string' && !(x.interpolatedVars && x.interpolatedVars.length))
    || x.type === 'number'
    || (x.type === 'ident' && (LITERAL_WORDS.has(x.value.toLowerCase()) || (x.value.toLowerCase() === 'array' && expr[k + 1] && expr[k + 1].value === '(')))
    || (x.type === 'punct' && LITERAL_PUNCT.has(x.value)) || x.value === '=>'
  ));
}

function analyzePhpXssInSlice(tokens, taintReturningFns, findings) {
  const tainted = new Map();
  // Variables whose latest assignment is a bare literal (`$id = 'jetpack-section';`) carry no request data.
  const literalVars = new Set();
  const assignOpts = { sanitizers: XSS_SANITIZERS, allowNumericCast: true, includeXssHelpers: true, literalVars };
  const echoOpts = {
    sanitizers: XSS_SANITIZERS,
    allowNumericCast: true,
    includeXssHelpers: true,
    includeStoredOptionXss: true,
    literalVars,
  };

  let inHtmlCtx = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'html_ctx') { inHtmlCtx = true; continue; }
    if (t.type === 'close_tag') { inHtmlCtx = false; continue; }
    if (t.type === 'ident' && t.value.toLowerCase() === 'function') literalVars.clear();
    if (t.type === 'var' && tokens[i + 1] && (tokens[i + 1].value === '=' || tokens[i + 1].value === '.=')) {
      const rhs = tokens.slice(i + 2, scanExprEnd(tokens, i + 2));
      if (isLiteralExpr(rhs) && (tokens[i + 1].value === '=' || literalVars.has(t.value))) literalVars.add(t.value);
      else literalVars.delete(t.value);
    }
    if (t.type === 'ident' && t.value.toLowerCase() === 'foreach' && tokens[i + 1] && tokens[i + 1].value === '(') {
      const closeParen = findMatchingDelim(tokens, i + 1, '(', ')');
      let asIdx = -1;
      for (let j = i + 2; j < closeParen; j += 1) {
        if (tokens[j].type === 'ident' && tokens[j].value.toLowerCase() === 'as') { asIdx = j; break; }
      }
      if (asIdx > i + 2) {
        const iterSrc = exprTaintSource(tokens.slice(i + 2, asIdx), tainted, taintReturningFns, assignOpts);
        for (let k = asIdx + 1; k < closeParen; k += 1) {
          if (tokens[k].type === 'var' && !SUPERGLOBALS.has(tokens[k].value)) {
            literalVars.delete(tokens[k].value);
            if (iterSrc) tainted.set(tokens[k].value, iterSrc);
            else tainted.delete(tokens[k].value);
          }
        }
      }
      continue;
    }
    if (trackAssignment(tokens, i, tainted, taintReturningFns, assignOpts)) continue;

    if (t.type !== 'ident') continue;
    const lower = t.value.toLowerCase();

    if (lower === 'echo' || lower === 'print') {
      const end = scanEchoEnd(tokens, i + 1);
      const expr = tokens.slice(i + 1, end);
      if (!isBooleanComparisonExpr(expr)) {
        const opts = inHtmlCtx ? { ...echoOpts, requireHtmlEscape: true } : echoOpts;
        const src = exprTaintSource(expr, tainted, taintReturningFns, opts);
        if (src) {
          findings.push({
            rule: 'wp-php:xss-echo',
            severity: 'error',
            line: t.line,
            message: `Unescaped untrusted input (${src}) reaches ${lower} output without esc_html()/esc_attr()/esc_url()/wp_kses()`,
            suggestion: 'Escape all dynamic output with esc_html(), esc_attr(), esc_url(), or wp_kses_post().',
          });
        }
      }
      continue;
    }

    if ((lower === 'printf' || lower === 'vprintf' || lower === '_e' || lower === '_ex') && tokens[i + 1] && tokens[i + 1].value === '(') {
      const closeParen = findMatchingDelim(tokens, i + 1, '(', ')');
      const args = splitTopLevelArgs(tokens, i + 2, closeParen);
      const checkArgs = (lower === '_e' || lower === '_ex') ? args.slice(0, 1) : args;
      const callOpts = (inHtmlCtx || lower === '_e' || lower === '_ex') ? { ...echoOpts, requireHtmlEscape: true } : echoOpts;
      for (const arg of checkArgs) {
        if (isBooleanComparisonExpr(arg)) continue;
        const src = exprTaintSource(arg, tainted, taintReturningFns, callOpts);
        if (src) {
          findings.push({
            rule: 'wp-php:xss-echo',
            severity: 'error',
            line: t.line,
            message: `Unescaped untrusted input (${src}) reaches ${t.value}() output without esc_html()/esc_attr()/esc_url()`,
            suggestion: 'Escape every dynamic argument with esc_html(), esc_attr(), or esc_url().',
          });
          break;
        }
      }
    }
  }
}


module.exports = { trackAssignment, analyzePhpXssInSlice };
