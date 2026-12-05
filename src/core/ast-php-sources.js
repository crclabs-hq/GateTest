'use strict';

/**
 * Shared PHP AST Token Helpers & Taint Source Classifiers (`ast-php-sources.js`).
 *
 * Used by `src/core/ast-php-taint.js` and `src/core/ast-php-wp-rules.js` to keep
 * every prover file modular and well under 400 lines. Zero regex heuristics over
 * raw source text.
 */

const SUPERGLOBALS = new Set(['$_GET', '$_POST', '$_REQUEST', '$_COOKIE']);
const HTTP_HEADER_SOURCE_FNS = new Set(['getallheaders', 'apache_request_headers']);
const TAINTED_SERVER_KEYS = new Set(['request_uri', 'query_string', 'path_info', 'php_self', 'script_name']);
const REST_REQUEST_METHODS = new Set([
  'get_param', 'get_params', 'get_json_params', 'get_body_params',
  'get_query_params', 'get_header', 'get_headers', 'get_body', 'get_url_params',
]);
const FILTER_INPUT_SOURCES = new Set(['input_get', 'input_post', 'input_cookie', 'input_request']);
const FILTER_SAFE_TYPES = new Set([
  'filter_sanitize_number_int', 'filter_sanitize_number_float',
  'filter_validate_int', 'filter_validate_float', 'filter_validate_boolean', 'filter_validate_bool',
]);
const SQL_SANITIZERS = new Set(['intval', 'absint', 'floatval', 'boolval', 'esc_sql', 'sanitize_key']);
const BOOL_PREDICATES = new Set([
  'isset', 'empty', 'in_array', 'defined', 'is_array', 'is_string', 'is_numeric', 'is_bool', 'boolval',
  'array_key_exists', 'is_null', 'is_int', 'is_integer', 'is_float', 'is_scalar', 'is_object',
]);
const COMPARISON_OPS = new Set(['===', '!==', '==', '!=', '<', '>', '<=', '>=']);
const CLIENT_HEADER_GETTER_RE = /^(?:wp_get_(?:raw_)?referer|get_?(?:ip|real_?ip|client_?ip|user_?ip|remote_?ip|remote_?addr|user_?agent|ua|referr?er|http_?header|request_?uri|current_?url))$/i;
const UNESCAPE_FNS = new Set(['html_entity_decode', 'htmlspecialchars_decode', 'stripslashes', 'urldecode', 'rawurldecode']);

function findMatchingDelimExact(tokens, openIdx, openChar, closeChar) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const v = tokens[i].value;
    if (v === openChar) depth += 1;
    else if (v === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingDelim(tokens, openIdx, openChar, closeChar) {
  const exact = findMatchingDelimExact(tokens, openIdx, openChar, closeChar);
  return exact >= 0 ? exact : tokens.length - 1;
}

function splitTopLevelArgs(tokens, startIdx, endIdx) {
  const args = [];
  let cur = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = startIdx; i < endIdx; i += 1) {
    const t = tokens[i];
    if (t.value === '(') paren += 1;
    else if (t.value === ')') paren -= 1;
    else if (t.value === '[') bracket += 1;
    else if (t.value === ']') bracket -= 1;
    else if (t.value === '{') brace += 1;
    else if (t.value === '}') brace -= 1;
    if (t.value === ',' && paren === 0 && bracket === 0 && brace === 0) {
      args.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (cur.length > 0) args.push(cur);
  return args;
}

function splitTopLevelTernary(exprTokens) {
  let toks = exprTokens;
  while (toks.length >= 2 && toks[0].value === '(' && findMatchingDelimExact(toks, 0, '(', ')') === toks.length - 1) {
    toks = toks.slice(1, -1);
  }
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let qIdx = -1;
  let nestedTernary = 0;
  for (let i = 0; i < toks.length; i += 1) {
    const v = toks[i].value;
    if (v === '(') paren += 1;
    else if (v === ')') paren -= 1;
    else if (v === '[') bracket += 1;
    else if (v === ']') bracket -= 1;
    else if (v === '{') brace += 1;
    else if (v === '}') brace -= 1;
    else if (paren === 0 && bracket === 0 && brace === 0) {
      if (v === '?') {
        if (qIdx < 0) qIdx = i;
        else nestedTernary += 1;
      } else if (v === ':' && qIdx >= 0) {
        if (nestedTernary === 0) {
          return {
            cond: toks.slice(0, qIdx),
            thenExpr: toks.slice(qIdx + 1, i),
            elseExpr: toks.slice(i + 1),
          };
        }
        nestedTernary -= 1;
      }
    }
  }
  return null;
}

function isSanitizedExpr(exprTokens, sanitizers = SQL_SANITIZERS, allowNumericCast = true) {
  if (!exprTokens || exprTokens.length === 0) return false;
  if (allowNumericCast && exprTokens.length >= 3 && exprTokens[0].value === '(' && exprTokens[2].value === ')') {
    const castType = String(exprTokens[1].value || '').toLowerCase();
    if (castType === 'int' || castType === 'integer' || castType === 'float' || castType === 'double' || castType === 'bool' || castType === 'boolean') return true;
  }
  if (exprTokens[0].type === 'ident' && sanitizers.has(exprTokens[0].value.toLowerCase()) && exprTokens[1] && exprTokens[1].value === '(') {
    const closeIdx = findMatchingDelim(exprTokens, 1, '(', ')');
    if (closeIdx === exprTokens.length - 1) return true;
  }
  return false;
}

function isRestRequestCall(tokens, idx) {
  const t = tokens[idx];
  if (!t || t.type !== 'var') return false;
  if (!tokens[idx + 1] || tokens[idx + 1].value !== '->') return false;
  const m = tokens[idx + 2];
  if (!m || m.type !== 'ident' || !REST_REQUEST_METHODS.has(m.value.toLowerCase())) return false;
  return Boolean(tokens[idx + 3] && tokens[idx + 3].value === '(');
}

function isTaintedServerAccess(tokens, idx) {
  const t = tokens[idx];
  if (!t || t.type !== 'var' || t.value !== '$_SERVER') return false;
  if (!tokens[idx + 1] || tokens[idx + 1].value !== '[') return false;
  const keyTok = tokens[idx + 2];
  if (!keyTok) return false;
  if (keyTok.type === 'string') {
    const key = keyTok.value.toLowerCase();
    return key.startsWith('http_') || TAINTED_SERVER_KEYS.has(key);
  }
  return keyTok.type !== 'number';
}

function isBooleanComparisonExpr(exprTokens) {
  if (!exprTokens || exprTokens.length === 0) return false;
  if (splitTopLevelTernary(exprTokens)) return false;
  if (exprTokens[0].type === 'ident' && BOOL_PREDICATES.has(exprTokens[0].value.toLowerCase()) && exprTokens[1] && exprTokens[1].value === '(') {
    if (findMatchingDelim(exprTokens, 1, '(', ')') === exprTokens.length - 1) return true;
  }
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < exprTokens.length; i += 1) {
    const v = exprTokens[i].value;
    if (v === '(') paren += 1;
    else if (v === ')') paren -= 1;
    else if (v === '[') bracket += 1;
    else if (v === ']') bracket -= 1;
    else if (paren === 0 && bracket === 0 && COMPARISON_OPS.has(v)) return true;
  }
  return false;
}

function scanExprEnd(tokens, startIdx) {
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
    else if ((v === ';' || v === ',') && paren === 0 && bracket === 0 && brace === 0) break;
    end += 1;
  }
  return end;
}

function isClientHeaderGetterCall(exprTokens, idx) {
  const t = exprTokens[idx];
  if (!t) return null;
  if (t.type === 'ident' && CLIENT_HEADER_GETTER_RE.test(t.value) && exprTokens[idx + 1] && exprTokens[idx + 1].value === '(') {
    return `${t.value}()`;
  }
  if ((t.type === 'ident' || t.type === 'var')
      && exprTokens[idx + 1] && (exprTokens[idx + 1].value === '::' || exprTokens[idx + 1].value === '->')
      && exprTokens[idx + 2] && exprTokens[idx + 2].type === 'ident'
      && CLIENT_HEADER_GETTER_RE.test(exprTokens[idx + 2].value)
      && exprTokens[idx + 3] && exprTokens[idx + 3].value === '(') {
    return `${t.value}${exprTokens[idx + 1].value}${exprTokens[idx + 2].value}()`;
  }
  return null;
}

function isImplicitRequestUriHelper(exprTokens, idx) {
  const t = exprTokens[idx];
  if (!t || t.type !== 'ident') return false;
  const lower = t.value.toLowerCase();
  if (lower !== 'add_query_arg' && lower !== 'remove_query_arg') return false;
  if (!exprTokens[idx + 1] || exprTokens[idx + 1].value !== '(') return false;
  const closeIdx = findMatchingDelim(exprTokens, idx + 1, '(', ')');
  const args = splitTopLevelArgs(exprTokens, idx + 2, closeIdx);
  if (lower === 'remove_query_arg') return args.length === 1;
  return args.length === 1 || (args.length === 2 && !args[0].some((x) => x.value === '=>' || (x.type === 'ident' && x.value.toLowerCase() === 'array')));
}

function isUnescapedStoredOption(exprTokens, idx) {
  const t = exprTokens[idx];
  if (!t) return null;
  if (t.type === 'ident') {
    const lower = t.value.toLowerCase();
    if (/^(?:options?|settings?)$/.test(lower) && exprTokens[idx + 1] && exprTokens[idx + 1].value === '::'
        && exprTokens[idx + 2] && exprTokens[idx + 2].type === 'ident'
        && /^get[a-z0-9_]*$/i.test(exprTokens[idx + 2].value)
        && exprTokens[idx + 3] && exprTokens[idx + 3].value === '(') {
      return `${t.value}::${exprTokens[idx + 2].value}()`;
    }
    if ((lower === 'get_option' || lower === 'get_site_option' || lower === 'get_theme_mod')
        && exprTokens[idx + 1] && exprTokens[idx + 1].value === '(') {
      const closeIdx = findMatchingDelim(exprTokens, idx + 1, '(', ')');
      const args = splitTopLevelArgs(exprTokens, idx + 2, closeIdx);
      const keyTok = args[0] && args[0][0];
      if (keyTok && keyTok.type === 'string' && /^(?:blog_charset|html_type|siteurl|home|date_format|time_format)$/.test(keyTok.value)) return null;
      return `${t.value}()`;
    }
  }
  if (t.type === 'var' && exprTokens[idx + 1] && exprTokens[idx + 1].value === '->'
      && exprTokens[idx + 2] && exprTokens[idx + 2].type === 'ident'
      && /^get_option$/i.test(exprTokens[idx + 2].value)
      && exprTokens[idx + 3] && exprTokens[idx + 3].value === '(') {
    return `${t.value}->${exprTokens[idx + 2].value}()`;
  }
  return null;
}

/**
 * The tokens outside every named function body. Each named function is analysed with its own taint
 * state, so the whole-file pass reads only this remainder: otherwise one method's `$query = ...`
 * taints a different method's parameter of the same name.
 */
function tokensOutsideFunctions(tokens, namedFns) {
  const inside = new Uint8Array(tokens.length);
  for (const fn of namedFns.values()) inside.fill(1, fn.bodyStart, fn.bodyEnd);
  return tokens.filter((_, i) => !inside[i]);
}

module.exports = {
  tokensOutsideFunctions,
  SUPERGLOBALS,
  HTTP_HEADER_SOURCE_FNS,
  FILTER_INPUT_SOURCES,
  FILTER_SAFE_TYPES,
  SQL_SANITIZERS,
  BOOL_PREDICATES,
  UNESCAPE_FNS,
  findMatchingDelim,
  findMatchingDelimExact,
  splitTopLevelArgs,
  splitTopLevelTernary,
  isSanitizedExpr,
  isRestRequestCall,
  isTaintedServerAccess,
  isBooleanComparisonExpr,
  scanExprEnd,
  isClientHeaderGetterCall,
  isImplicitRequestUriHelper,
  isUnescapedStoredOption,
};
