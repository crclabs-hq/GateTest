'use strict';

/**
 * Intra- & Inter-Procedural PHP AST Dataflow Taint Engine (`ast-php-taint.js`).
 *
 * Shared by `src/core/ast-php.js` and `src/core/ast-php-wp-rules.js` to track
 * untrusted PHP superglobals, HTTP header sources, `foreach` loop bindings,
 * array-element writes, and intra-file helper returns into `$wpdb` SQL sinks
 * (`wp-php:wpdb-sqli`) and `define()` constant sinks (`wp-php:untrusted-define`).
 */

const {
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
  tokensOutsideFunctions,
} = require('./ast-php-sources');

const WPDB_SINKS = new Set(['query', 'get_results', 'get_var', 'get_row', 'get_col']);

function hasEntQuotesFlag(exprTokens, openParenIdx, closeIdx) {
  const hArgs = splitTopLevelArgs(exprTokens, openParenIdx + 1, closeIdx);
  return hArgs.length >= 2 && hArgs[1].some((tok) => tok.type === 'ident' && tok.value.toUpperCase() === 'ENT_QUOTES');
}

// A variable the caller proved holds only a literal is not an attacker-chosen value, tainted or not.
const isLiteralVar = (opts, taintedVars, name) => Boolean(opts.literalVars && opts.literalVars.has(name) && !taintedVars.has(name));

function exprTaintSource(exprTokens, taintedVars, taintReturningFns, opts = {}) {
  if (!exprTokens || exprTokens.length === 0) return null;
  const sanitizers = opts.sanitizers || SQL_SANITIZERS;
  const allowNumericCast = opts.allowNumericCast !== false;
  const ternary = splitTopLevelTernary(exprTokens);
  if (ternary) {
    const thenSrc = ternary.thenExpr.length > 0
      ? exprTaintSource(ternary.thenExpr, taintedVars, taintReturningFns, opts)
      : exprTaintSource(ternary.cond, taintedVars, taintReturningFns, opts);
    if (thenSrc) return thenSrc;
    return exprTaintSource(ternary.elseExpr, taintedVars, taintReturningFns, opts);
  }
  if (isSanitizedExpr(exprTokens, sanitizers, allowNumericCast)) return null;

  for (let i = 0; i < exprTokens.length; i += 1) {
    const t = exprTokens[i];
    if (allowNumericCast && t.value === '(' && exprTokens[i + 2] && exprTokens[i + 2].value === ')') {
      const castType = String(exprTokens[i + 1].value || '').toLowerCase();
      if (castType === 'int' || castType === 'integer' || castType === 'float' || castType === 'double' || castType === 'bool' || castType === 'boolean') {
        const nextTok = exprTokens[i + 3];
        if (nextTok && nextTok.type === 'var') {
          i += 3;
          if (exprTokens[i + 1] && exprTokens[i + 1].value === '[') i = findMatchingDelim(exprTokens, i + 1, '[', ']');
          continue;
        }
      }
    }
    if (t.type === 'ident' && (t.value.toLowerCase() === 'htmlentities' || t.value.toLowerCase() === 'htmlspecialchars')
        && exprTokens[i + 1] && exprTokens[i + 1].value === '(') {
      const closeIdx = findMatchingDelim(exprTokens, i + 1, '(', ')');
      if (hasEntQuotesFlag(exprTokens, i + 1, closeIdx)) { i = closeIdx; continue; }
      if (opts.includeXssHelpers) return `${t.value}(missing ENT_QUOTES)`;
    }
    if (t.type === 'ident' && t.value.toLowerCase() === 'array_map' && exprTokens[i + 1] && exprTokens[i + 1].value === '(') {
      const closeIdx = findMatchingDelim(exprTokens, i + 1, '(', ')');
      const mapArgs = splitTopLevelArgs(exprTokens, i + 2, closeIdx);
      const cb = mapArgs[0] && mapArgs[0][0];
      if (cb && cb.type === 'string' && sanitizers.has(cb.value.replace(/^\\+/, '').toLowerCase())) {
        i = closeIdx;
        continue;
      }
    }
    if (t.type === 'ident' && (sanitizers.has(t.value.toLowerCase()) || BOOL_PREDICATES.has(t.value.toLowerCase()))
        && exprTokens[i + 1] && exprTokens[i + 1].value === '(') {
      i = findMatchingDelim(exprTokens, i + 1, '(', ')');
      continue;
    }
    if (t.type === 'var' && t.value === '$wpdb' && exprTokens[i + 1] && exprTokens[i + 1].value === '->'
        && exprTokens[i + 2] && exprTokens[i + 2].value.toLowerCase() === 'prepare'
        && exprTokens[i + 3] && exprTokens[i + 3].value === '(') {
      const closeIdx = findMatchingDelim(exprTokens, i + 3, '(', ')');
      const prepArgs = splitTopLevelArgs(exprTokens, i + 4, closeIdx);
      const fmtSrc = exprTaintSource(prepArgs[0] || [], taintedVars, taintReturningFns, opts);
      if (fmtSrc) return fmtSrc;
      i = closeIdx;
      continue;
    }
    if (t.type === 'ident' && t.value.toLowerCase() === 'apply_filters' && exprTokens[i + 1] && exprTokens[i + 1].value === '(') {
      const closeIdx = findMatchingDelim(exprTokens, i + 1, '(', ')');
      const filterArgs = splitTopLevelArgs(exprTokens, i + 2, closeIdx);
      const valSrc = filterArgs[1] ? exprTaintSource(filterArgs[1], taintedVars, taintReturningFns, opts) : null;
      if (valSrc) return valSrc;
      i = closeIdx;
      continue;
    }
    if (t.type === 'ident' && t.value.toLowerCase() === 'file_get_contents' && exprTokens[i + 1] && exprTokens[i + 1].value === '(') {
      const closeIdx = findMatchingDelim(exprTokens, i + 1, '(', ')');
      const fgArgs = splitTopLevelArgs(exprTokens, i + 2, closeIdx);
      if (fgArgs[0] && fgArgs[0].length === 1 && fgArgs[0][0].type === 'string' && fgArgs[0][0].value.toLowerCase() === 'php://input') {
        return 'php://input';
      }
    }
    if (t.type === 'ident' && t.value.toLowerCase() === 'filter_input' && exprTokens[i + 1] && exprTokens[i + 1].value === '(') {
      const closeIdx = findMatchingDelim(exprTokens, i + 1, '(', ')');
      const fiArgs = splitTopLevelArgs(exprTokens, i + 2, closeIdx);
      const srcConst = fiArgs[0] && fiArgs[0][0] && fiArgs[0][0].type === 'ident' ? fiArgs[0][0].value.toLowerCase() : '';
      const filterConst = fiArgs[2] && fiArgs[2][0] && fiArgs[2][0].type === 'ident' ? fiArgs[2][0].value.toLowerCase() : '';
      if (FILTER_INPUT_SOURCES.has(srcConst) && !(allowNumericCast && FILTER_SAFE_TYPES.has(filterConst))) {
        return `filter_input(${fiArgs[0][0].value})`;
      }
      i = closeIdx;
      continue;
    }
    if (t.type === 'ident' && /^(?:request|httprequest|input)$/i.test(t.value)
        && exprTokens[i + 1] && exprTokens[i + 1].value === '::'
        && exprTokens[i + 2] && exprTokens[i + 2].type === 'ident'
        && /^(?:get|getparam|getvar|param|post|query|input)$/i.test(exprTokens[i + 2].value)
        && exprTokens[i + 3] && exprTokens[i + 3].value === '(') {
      return `${t.value}::${exprTokens[i + 2].value}()`;
    }
    if (opts.includeXssHelpers) {
      if (isImplicitRequestUriHelper(exprTokens, i)) return `${t.value}(REQUEST_URI)`;
      const hdrGetter = isClientHeaderGetterCall(exprTokens, i);
      if (hdrGetter) return hdrGetter;
      if (t.type === 'ident' && UNESCAPE_FNS.has(t.value.toLowerCase()) && exprTokens[i + 1] && exprTokens[i + 1].value === '(') {
        return `${t.value}()`;
      }
    }
    if (opts.includeStoredOptionXss) {
      const optSrc = isUnescapedStoredOption(exprTokens, i);
      if (optSrc) return optSrc;
    }
    if (isRestRequestCall(exprTokens, i)) {
      if (opts.includeRestRequest) return `${t.value}->${exprTokens[i + 2].value}()`;
    }
    if (opts.includeRestRequest && t.type === 'var' && (t.value === '$request' || t.value === '$req') && exprTokens[i + 1] && exprTokens[i + 1].value === '[') {
      return `${t.value}[]`;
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

  if (opts.requireHtmlEscape) {
    for (let i = 0; i < exprTokens.length; i += 1) {
      const t = exprTokens[i];
      if (allowNumericCast && t.value === '(' && exprTokens[i + 2] && exprTokens[i + 2].value === ')') {
        const castType = String(exprTokens[i + 1].value || '').toLowerCase();
        if (castType === 'int' || castType === 'integer' || castType === 'float' || castType === 'double' || castType === 'bool' || castType === 'boolean') {
          i += 3;
          continue;
        }
      }
      if (t.type === 'ident' && (t.value.toLowerCase() === 'htmlentities' || t.value.toLowerCase() === 'htmlspecialchars')
          && exprTokens[i + 1] && exprTokens[i + 1].value === '(') {
        const closeIdx = findMatchingDelim(exprTokens, i + 1, '(', ')');
        if (hasEntQuotesFlag(exprTokens, i + 1, closeIdx)) { i = closeIdx; continue; }
      }
      if (t.type === 'ident' && (sanitizers.has(t.value.toLowerCase()) || BOOL_PREDICATES.has(t.value.toLowerCase())
          || t.value.toLowerCase() === '__' || t.value.toLowerCase() === '_x' || t.value.toLowerCase() === '_n')
          && exprTokens[i + 1] && exprTokens[i + 1].value === '(') {
        i = findMatchingDelim(exprTokens, i + 1, '(', ')');
        continue;
      }
      if (t.type === 'var' && !isLiteralVar(opts, taintedVars, t.value)) return t.value;
      if (t.type === 'string' && Array.isArray(t.interpolatedVars)) {
        const live = t.interpolatedVars.find((iv) => !isLiteralVar(opts, taintedVars, iv.name));
        if (live) return live.raw;
      }
      if (t.type === 'ident' && exprTokens[i + 1] && exprTokens[i + 1].value === '(') {
        const lw = t.value.toLowerCase();
        if (lw !== 'array' && lw !== 'trim' && lw !== 'strtolower' && lw !== 'strtoupper') return `${t.value}()`;
      }
      if (t.type === 'ident' && exprTokens[i + 1] && exprTokens[i + 1].value === '::'
          && exprTokens[i + 2] && exprTokens[i + 2].type === 'ident' && exprTokens[i + 3] && exprTokens[i + 3].value === '(') {
        return `${t.value}::${exprTokens[i + 2].value}()`;
      }
    }
  }
  return null;
}

function analyzePhpTaintInSlice(tokens, findings, taintReturningFns, onReturn, initialTaint = null) {
  const tainted = new Map(initialTaint || []);
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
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
  return tainted;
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
  tokensOutsideFunctions,
  SUPERGLOBALS,
  SQL_SANITIZERS,
  findMatchingDelim,
  findMatchingDelimExact,
  splitTopLevelArgs,
  scanExprEnd,
  exprTaintSource,
  isBooleanComparisonExpr,
  analyzePhpTaintInSlice,
  collectTaintReturningFunctions,
};
