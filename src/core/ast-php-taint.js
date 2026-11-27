'use strict';

/**
 * Intra- & Inter-Procedural PHP AST Dataflow Taint Helper (`ast-php-taint.js`).
 *
 * Shared by `src/core/ast-php.js` to track untrusted PHP superglobals
 * (`$_GET`, `$_POST`, `$_REQUEST`, `$_COOKIE`), HTTP header sources
 * (`getallheaders()`, `apache_request_headers()`, `$_SERVER['HTTP_*']`),
 * `foreach` loop bindings, array-element writes, and intra-file helper returns
 * into `$wpdb` SQL sinks (`wp-php:wpdb-sqli`) and `define()` constant sinks
 * (`wp-php:untrusted-define`). Zero regex heuristics.
 */

const SUPERGLOBALS = new Set(['$_GET', '$_POST', '$_REQUEST', '$_COOKIE']);
const HTTP_HEADER_SOURCE_FNS = new Set(['getallheaders', 'apache_request_headers']);
const TAINTED_SERVER_KEYS = new Set(['request_uri', 'query_string', 'path_info']);
const WPDB_SINKS = new Set(['query', 'get_results', 'get_var', 'get_row', 'get_col']);
const SQL_SANITIZERS = new Set(['intval', 'absint', 'floatval', 'boolval', 'esc_sql', 'sanitize_key']);
const BOOL_PREDICATES = new Set(['isset', 'empty', 'in_array', 'defined', 'is_array', 'is_string', 'is_numeric', 'is_bool', 'boolval']);
const COMPARISON_OPS = new Set(['===', '!==', '==', '!=', '<', '>', '<=', '>=']);

function findMatchingDelim(tokens, openIdx, openChar, closeChar) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const v = tokens[i].value;
    if (v === openChar) depth += 1;
    else if (v === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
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

function isSanitizedExpr(exprTokens) {
  if (!exprTokens || exprTokens.length === 0) return false;
  if (exprTokens.length >= 3 && exprTokens[0].value === '(' && exprTokens[2].value === ')') {
    const castType = String(exprTokens[1].value || '').toLowerCase();
    if (castType === 'int' || castType === 'integer' || castType === 'float' || castType === 'bool' || castType === 'boolean') return true;
  }
  if (exprTokens[0].type === 'ident' && SQL_SANITIZERS.has(exprTokens[0].value.toLowerCase()) && exprTokens[1] && exprTokens[1].value === '(') {
    const closeIdx = findMatchingDelim(exprTokens, 1, '(', ')');
    if (closeIdx === exprTokens.length - 1) return true;
  }
  if (
    exprTokens.length >= 4
    && exprTokens[0].type === 'var' && exprTokens[0].value === '$wpdb'
    && exprTokens[1].value === '->'
    && exprTokens[2].type === 'ident' && exprTokens[2].value.toLowerCase() === 'prepare'
    && exprTokens[3].value === '('
  ) {
    return true;
  }
  return false;
}

function isTaintedServerAccess(tokens, idx) {
  const t = tokens[idx];
  if (!t || t.type !== 'var' || t.value !== '$_SERVER') return false;
  if (!tokens[idx + 1] || tokens[idx + 1].value !== '[') return false;
  const keyTok = tokens[idx + 2];
  if (!keyTok || keyTok.type !== 'string') return false;
  const key = keyTok.value.toLowerCase();
  return key.startsWith('http_') || TAINTED_SERVER_KEYS.has(key);
}

function isBooleanComparisonExpr(exprTokens) {
  if (!exprTokens || exprTokens.length === 0) return false;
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

function exprTaintSource(exprTokens, taintedVars, taintReturningFns) {
  if (!exprTokens || exprTokens.length === 0) return null;
  if (isSanitizedExpr(exprTokens)) return null;

  for (let i = 0; i < exprTokens.length; i += 1) {
    const t = exprTokens[i];
    if (t.type === 'ident' && SQL_SANITIZERS.has(t.value.toLowerCase()) && exprTokens[i + 1] && exprTokens[i + 1].value === '(') {
      i = findMatchingDelim(exprTokens, i + 1, '(', ')');
      continue;
    }
    if (
      t.type === 'var' && t.value === '$wpdb'
      && exprTokens[i + 1] && exprTokens[i + 1].value === '->'
      && exprTokens[i + 2] && exprTokens[i + 2].value.toLowerCase() === 'prepare'
      && exprTokens[i + 3] && exprTokens[i + 3].value === '('
    ) {
      i = findMatchingDelim(exprTokens, i + 3, '(', ')');
      continue;
    }
    if (t.type === 'ident' && exprTokens[i + 1] && exprTokens[i + 1].value === '(') {
      const lower = t.value.toLowerCase();
      if (HTTP_HEADER_SOURCE_FNS.has(lower) || (taintReturningFns && taintReturningFns.has(lower))) {
        return `${t.value}()`;
      }
    }
    if (isTaintedServerAccess(exprTokens, i)) return `$_SERVER[${exprTokens[i + 2].value}]`;
    if (t.type === 'var') {
      if (SUPERGLOBALS.has(t.value)) return t.value;
      if (taintedVars.has(t.value)) return taintedVars.get(t.value);
    }
    if (t.type === 'string' && Array.isArray(t.interpolatedVars)) {
      for (const iv of t.interpolatedVars) {
        if (SUPERGLOBALS.has(iv.name)) return iv.raw;
        if (taintedVars.has(iv.name)) return taintedVars.get(iv.name);
      }
    }
  }
  return null;
}

function analyzePhpTaintInSlice(tokens, findings, taintReturningFns, onReturn) {
  const tainted = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];

    // foreach (<iterable> as [$key =>] [&]$val): propagate iterable taint into loop bindings
    if (t.type === 'ident' && t.value.toLowerCase() === 'foreach' && tokens[i + 1] && tokens[i + 1].value === '(') {
      const closeParen = findMatchingDelim(tokens, i + 1, '(', ')');
      let asIdx = -1;
      let depth = 0;
      for (let j = i + 2; j < closeParen; j += 1) {
        const v = tokens[j].value;
        if (v === '(' || v === '[') depth += 1;
        else if (v === ')' || v === ']') depth -= 1;
        else if (depth === 0 && tokens[j].type === 'ident' && v.toLowerCase() === 'as') { asIdx = j; break; }
      }
      if (asIdx > i + 2) {
        const iterTokens = tokens.slice(i + 2, asIdx);
        let iterSrc = exprTaintSource(iterTokens, tainted, taintReturningFns);
        if (!iterSrc && iterTokens.some((tok) => tok.type === 'var' && tok.value === '$_SERVER')) iterSrc = '$_SERVER';
        for (let k = asIdx + 1; k < closeParen; k += 1) {
          if (tokens[k].type === 'var' && !SUPERGLOBALS.has(tokens[k].value)) {
            if (iterSrc) tainted.set(tokens[k].value, iterSrc);
            else tainted.delete(tokens[k].value);
          }
        }
      }
      continue;
    }

    // Array-element assignment: $arr[...] = <expr>;
    if (t.type === 'var' && !SUPERGLOBALS.has(t.value) && tokens[i + 1] && tokens[i + 1].value === '[') {
      const closeBr = findMatchingDelim(tokens, i + 1, '[', ']');
      const op = tokens[closeBr + 1] && tokens[closeBr + 1].value;
      if (op === '=' || op === '.=' || op === '??=') {
        const end = scanExprEnd(tokens, closeBr + 2);
        const src = exprTaintSource(tokens.slice(closeBr + 2, end), tainted, taintReturningFns);
        if (src) tainted.set(t.value, src);
      }
      continue;
    }

    // Variable assignment: $x = <expr>; or $x .= <expr>; or $x ??= <expr>;
    if (
      t.type === 'var' && !SUPERGLOBALS.has(t.value)
      && tokens[i + 1]
      && (tokens[i + 1].value === '=' || tokens[i + 1].value === '.=' || tokens[i + 1].value === '??=')
    ) {
      const end = scanExprEnd(tokens, i + 2);
      const src = exprTaintSource(tokens.slice(i + 2, end), tainted, taintReturningFns);
      if (src) tainted.set(t.value, src);
      else if (tokens[i + 1].value === '=') tainted.delete(t.value);
      continue;
    }

    if (onReturn && t.type === 'ident' && t.value.toLowerCase() === 'return') {
      const end = scanExprEnd(tokens, i + 1);
      const src = exprTaintSource(tokens.slice(i + 1, end), tainted, taintReturningFns);
      if (src) onReturn(src);
      continue;
    }

    if (!findings) continue;

    // Sink 1: $wpdb->query(...) / get_results / get_var / get_row / get_col
    if (
      t.type === 'var' && t.value === '$wpdb'
      && tokens[i + 1] && tokens[i + 1].value === '->'
      && tokens[i + 2] && tokens[i + 2].type === 'ident' && WPDB_SINKS.has(tokens[i + 2].value.toLowerCase())
      && tokens[i + 3] && tokens[i + 3].value === '('
    ) {
      const sinkName = tokens[i + 2].value;
      const closeParen = findMatchingDelim(tokens, i + 3, '(', ')');
      const args = splitTopLevelArgs(tokens, i + 4, closeParen);
      const src = exprTaintSource(args[0] || [], tainted, taintReturningFns);
      if (src) {
        findings.push({
          rule: 'wp-php:wpdb-sqli',
          severity: 'error',
          line: t.line,
          message: `Untrusted input (${src}) reaches $wpdb->${sinkName}() without $wpdb->prepare() or numeric sanitization`,
          suggestion: 'Wrap dynamic SQL parameters in $wpdb->prepare("SELECT ... WHERE id = %d", $id).',
        });
      }
      continue;
    }

    // Sink 2: define('CONST', $untrusted) — untrusted constant injection
    if (t.type === 'ident' && t.value.toLowerCase() === 'define' && tokens[i + 1] && tokens[i + 1].value === '(') {
      const closeParen = findMatchingDelim(tokens, i + 1, '(', ')');
      const args = splitTopLevelArgs(tokens, i + 2, closeParen);
      if (args.length >= 2 && !isBooleanComparisonExpr(args[1])) {
        const src = exprTaintSource(args[1], tainted, taintReturningFns);
        if (src) {
          findings.push({
            rule: 'wp-php:untrusted-define',
            severity: 'error',
            line: t.line,
            message: `Untrusted input (${src}) flows into define() constant value without validation`,
            suggestion: 'Never define PHP constants (such as ABSPATH or path roots) from raw HTTP headers or request input.',
          });
        }
      }
    }
  }
}

function collectTaintReturningFunctions(namedFns) {
  const returning = new Set();
  for (let pass = 0; pass < 2; pass += 1) {
    for (const fn of namedFns.values()) {
      const lower = fn.name.toLowerCase();
      if (returning.has(lower)) continue;
      let hit = false;
      analyzePhpTaintInSlice(fn.bodyTokens, null, returning, () => { hit = true; });
      if (hit) returning.add(lower);
    }
  }
  return returning;
}

module.exports = {
  SUPERGLOBALS,
  findMatchingDelim,
  splitTopLevelArgs,
  analyzePhpTaintInSlice,
  collectTaintReturningFunctions,
};
