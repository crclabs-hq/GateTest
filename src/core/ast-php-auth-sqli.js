'use strict';

/**
 * General Structural PHP/WordPress Auth & SQLi Provers (`ast-php-auth-sqli.js`).
 *
 * Pure token-tree and intra-file call-graph analyzers built on `ast-php-lexer`:
 *   1. Unverified `determine_current_user` identity-switching filters/methods and
 *      OOP method-tainted `wp_set_current_user` / `wp_set_auth_cookie` calls
 *      (`wp-php:unauth-state-mutation`).
 *   2. OOP DB-wrapper (`$this->wpdb`, `$this->db`, `$db`) and inter-procedural
 *      caller-to-callee SQL injection provers (`wp-php:wpdb-sqli`), with strict
 *      `in_array(..., true)` and `array_map('intval'|'absint'|...)` precision.
 */

const { tokenizePhp } = require('./ast-php-lexer');
const {
  SUPERGLOBALS, SQL_SANITIZERS, findMatchingDelim, splitTopLevelArgs,
  scanExprEnd, exprTaintSource, isBooleanComparisonExpr, tokensOutsideFunctions,
} = require('./ast-php-taint');

const WPDB_SINKS = new Set(['query', 'get_results', 'get_var', 'get_row', 'get_col']);
const WP_SPECIFIC_SINKS = new Set(['get_results', 'get_var', 'get_row', 'get_col']);
const DB_RECEIVER_VARS = new Set(['$wpdb', '$db']);
const DB_RECEIVER_PROPS = new Set(['wpdb', 'db']);
const SESSION_SINKS = new Set(['wp_set_current_user', 'set_current_user', 'wp_set_auth_cookie', 'wp_generate_auth_cookie']);
const IDENTITY_HOOKS = new Set(['determine_current_user']);
const IDENTITY_FN_RE = /^determine_current_user(?:$|_)/i;
const AUTH_VERIFY_FNS = new Set([
  'wp_validate_auth_cookie', 'wp_authenticate', 'wp_check_password', 'check_password_reset_key',
  'hash_equals', 'password_verify', 'openssl_verify', 'sodium_crypto_sign_verify_detached',
  'wp_verify_application_password', 'wp_verify_nonce', 'check_ajax_referer', 'check_admin_referer',
  'current_user_can', 'user_can', 'is_super_admin', 'auth_redirect',
]);
const AUTH_VERIFY_RE = /(?:verify_?(?:signature|token|jwt|hmac|request|nonce|auth|session|cookie|header|key)|validate_?(?:token|jwt|signature|auth|cookie|session|request)|authenticate|check_?(?:signature|token|auth|hmac|password|nonce|permission)|permissions?_?check)/i;
const COOKIE_VALIDATORS = new Set(['wp_validate_auth_cookie', 'validate_auth_cookie', 'validate_cookie']);
const SQL_VERB_RE = /\b(?:SELECT|INSERT|UPDATE|DELETE|REPLACE|SHOW|ALTER|DROP)\b/i;

const hasFindingAt = (findings, rule, line) => findings.some((f) => f.rule === rule && f.line === line);

function isAuthVerifyCall(tokens, idx) {
  const t = tokens[idx];
  if (!t || t.type !== 'ident' || !tokens[idx + 1] || tokens[idx + 1].value !== '(') return false;
  const lower = t.value.toLowerCase();
  return AUTH_VERIFY_FNS.has(lower) || AUTH_VERIFY_RE.test(lower);
}

function stripPropDbPrepare(exprTokens) {
  const out = [];
  for (let i = 0; i < exprTokens.length; i += 1) {
    if (exprTokens[i].type === 'var' && DB_RECEIVER_VARS.has(exprTokens[i].value)
        && exprTokens[i + 1] && exprTokens[i + 1].value === '->'
        && exprTokens[i + 2] && exprTokens[i + 2].type === 'ident'
        && exprTokens[i + 2].value.toLowerCase() === 'prepare'
        && exprTokens[i + 3] && exprTokens[i + 3].value === '(') {
      const closeIdx = findMatchingDelim(exprTokens, i + 3, '(', ')');
      const prepArgs = splitTopLevelArgs(exprTokens, i + 4, closeIdx);
      out.push(...(prepArgs[0] || []));
      i = closeIdx;
      continue;
    }
    if ((exprTokens[i].type === 'var' || exprTokens[i].type === 'ident')
        && exprTokens[i + 1] && exprTokens[i + 1].value === '->'
        && exprTokens[i + 2] && exprTokens[i + 2].type === 'ident'
        && DB_RECEIVER_PROPS.has(exprTokens[i + 2].value.toLowerCase())
        && exprTokens[i + 3] && exprTokens[i + 3].value === '->'
        && exprTokens[i + 4] && exprTokens[i + 4].type === 'ident'
        && exprTokens[i + 4].value.toLowerCase() === 'prepare'
        && exprTokens[i + 5] && exprTokens[i + 5].value === '(') {
      const closeIdx = findMatchingDelim(exprTokens, i + 5, '(', ')');
      const prepArgs = splitTopLevelArgs(exprTokens, i + 6, closeIdx);
      out.push(...(prepArgs[0] || []));
      i = closeIdx;
      continue;
    }
    out.push(exprTokens[i]);
  }
  return out;
}

function exprTaintWithMethods(exprTokens, taintedVars, taintFns, opts = {}) {
  if (!exprTokens || exprTokens.length === 0) return null;
  const cleaned = opts.sqlMode ? stripPropDbPrepare(exprTokens) : exprTokens;
  const base = exprTaintSource(cleaned, taintedVars, taintFns, opts);
  if (base) return base;
  if (!taintFns || taintFns.size === 0) return null;
  for (let i = 0; i < cleaned.length - 3; i += 1) {
    const recv = cleaned[i];
    const op = cleaned[i + 1] && cleaned[i + 1].value;
    const meth = cleaned[i + 2];
    const open = cleaned[i + 3] && cleaned[i + 3].value;
    if ((recv.type === 'var' || recv.type === 'ident') && (op === '->' || op === '::')
        && meth && meth.type === 'ident' && open === '(' && taintFns.has(meth.value.toLowerCase())) {
      return `${recv.value}${op}${meth.value}()`;
    }
  }
  return null;
}

const AUTH_TAINT_OPTS = { sanitizers: COOKIE_VALIDATORS, allowNumericCast: false, includeRestRequest: true };
const SQL_TAINT_OPTS = { sanitizers: SQL_SANITIZERS, allowNumericCast: true, includeRestRequest: true };

function collectStrictAuthTaintMethods(namedFns, opts = AUTH_TAINT_OPTS) {
  const returning = new Set();
  for (let pass = 0; pass < 2; pass += 1) {
    for (const fn of namedFns.values()) {
      const lower = fn.name.toLowerCase();
      if (returning.has(lower)) continue;
      const tainted = new Map();
      let guarded = false;
      const toks = fn.bodyTokens;
      for (let i = 0; i < toks.length; i += 1) {
        if (isAuthVerifyCall(toks, i)) { guarded = true; continue; }
        const t = toks[i];
        if (t.type === 'var' && !SUPERGLOBALS.has(t.value) && toks[i + 1]
            && (toks[i + 1].value === '=' || toks[i + 1].value === '.=' || toks[i + 1].value === '??=')) {
          const end = scanExprEnd(toks, i + 2);
          const src = exprTaintWithMethods(toks.slice(i + 2, end), tainted, returning, opts);
          if (src) tainted.set(t.value, src);
          else if (toks[i + 1].value === '=') tainted.delete(t.value);
        } else if (!guarded && t.type === 'ident' && t.value.toLowerCase() === 'return') {
          const expr = toks.slice(i + 1, scanExprEnd(toks, i + 1));
          if (!isBooleanComparisonExpr(expr) && exprTaintWithMethods(expr, tainted, returning, opts)) {
            returning.add(lower);
            break;
          }
        }
      }
    }
  }
  return returning;
}

function resolveHookCallback(handlerArg, namedFns) {
  if (!handlerArg || handlerArg.length === 0) return null;
  if (handlerArg.length === 1 && handlerArg[0].type === 'string' && namedFns.has(handlerArg[0].value)) return namedFns.get(handlerArg[0].value);
  const methodStr = handlerArg.find((tok, idx) => tok.type === 'string' && idx > 0 && handlerArg[idx - 1].value === ',' && namedFns.has(tok.value));
  if (methodStr) return namedFns.get(methodStr.value);
  const braceIdx = handlerArg.findIndex((tok) => tok.value === '{');
  return braceIdx >= 0
    ? { name: 'anonymous_closure', bodyTokens: handlerArg.slice(braceIdx + 1, findMatchingDelim(handlerArg, braceIdx, '{', '}')) }
    : null;
}

function analyzeIdentitySwitchBody(fnName, bodyTokens, authTaintFns, findings, checkReturnSink) {
  const tainted = new Map();
  const opts = { sanitizers: COOKIE_VALIDATORS, allowNumericCast: false, includeRestRequest: true };
  let hasGuard = false;
  for (let i = 0; i < bodyTokens.length; i += 1) {
    if (isAuthVerifyCall(bodyTokens, i)) { hasGuard = true; continue; }
    const t = bodyTokens[i];
    if (t.type === 'var' && !SUPERGLOBALS.has(t.value) && bodyTokens[i + 1]
        && (bodyTokens[i + 1].value === '=' || bodyTokens[i + 1].value === '.=' || bodyTokens[i + 1].value === '??=')) {
      const rhs = bodyTokens.slice(i + 2, scanExprEnd(bodyTokens, i + 2));
      const src = isBooleanComparisonExpr(rhs) ? null : exprTaintWithMethods(rhs, tainted, authTaintFns, opts);
      if (src) tainted.set(t.value, src);
      else if (bodyTokens[i + 1].value === '=') tainted.delete(t.value);
      continue;
    }
    if (hasGuard) continue;
    if (checkReturnSink && t.type === 'ident' && t.value.toLowerCase() === 'return') {
      const expr = bodyTokens.slice(i + 1, scanExprEnd(bodyTokens, i + 1));
      const src = isBooleanComparisonExpr(expr) ? null : exprTaintWithMethods(expr, tainted, authTaintFns, opts);
      if (src && !hasFindingAt(findings, 'wp-php:unauth-state-mutation', t.line)) {
        findings.push({
          rule: 'wp-php:unauth-state-mutation', severity: 'error', line: t.line,
          message: `Unverified untrusted input (${src}) returned as user identity from determine_current_user filter ${fnName}() without cryptographic or authentication verification`,
          suggestion: 'Verify a cryptographic signature, auth cookie, or application password before returning a user ID from determine_current_user.',
        });
      }
    } else if (t.type === 'ident' && SESSION_SINKS.has(t.value.toLowerCase()) && bodyTokens[i + 1] && bodyTokens[i + 1].value === '(') {
      const args = splitTopLevelArgs(bodyTokens, i + 2, findMatchingDelim(bodyTokens, i + 1, '(', ')'));
      const src = args[0] ? exprTaintWithMethods(args[0], tainted, authTaintFns, opts) : null;
      if (src && !hasFindingAt(findings, 'wp-php:unauth-state-mutation', t.line)) {
        findings.push({
          rule: 'wp-php:unauth-state-mutation', severity: 'error', line: t.line,
          message: `Unverified untrusted input (${src}) reaches ${t.value}() in ${fnName}() without cryptographic or authentication verification`,
          suggestion: 'Verify credentials, HMAC/signature, or wp_validate_auth_cookie() before switching the current WordPress user.',
        });
      }
    }
  }
}

function matchDbSinkCall(tokens, i) {
  const t = tokens[i];
  if (!t || t.type !== 'var' || !tokens[i + 1] || tokens[i + 1].value !== '->' || !tokens[i + 2] || tokens[i + 2].type !== 'ident') return null;
  if (DB_RECEIVER_VARS.has(t.value) && WPDB_SINKS.has(tokens[i + 2].value.toLowerCase()) && tokens[i + 3] && tokens[i + 3].value === '(') {
    return { receiver: t.value, sink: tokens[i + 2].value, openIdx: i + 3, line: t.line };
  }
  if (DB_RECEIVER_PROPS.has(tokens[i + 2].value.toLowerCase()) && tokens[i + 3] && tokens[i + 3].value === '->'
      && tokens[i + 4] && tokens[i + 4].type === 'ident' && WPDB_SINKS.has(tokens[i + 4].value.toLowerCase())
      && tokens[i + 5] && tokens[i + 5].value === '(') {
    return { receiver: `${t.value}->${tokens[i + 2].value}`, sink: tokens[i + 4].value, openIdx: i + 5, line: t.line };
  }
  return null;
}

function hasStrictInArrayClear(tokens, i) {
  if (tokens[i].type !== 'ident' || tokens[i].value.toLowerCase() !== 'in_array' || !tokens[i + 1] || tokens[i + 1].value !== '(') return null;
  const args = splitTopLevelArgs(tokens, i + 2, findMatchingDelim(tokens, i + 1, '(', ')'));
  if (args.length < 3 || !args[2].some((tok) => tok.type === 'ident' && tok.value.toLowerCase() === 'true')) return null;
  const varTok = args[0] && args[0].find((tok) => tok.type === 'var' && !SUPERGLOBALS.has(tok.value));
  return varTok ? varTok.value : null;
}

function analyzeSqlSlice(tokens, taintFns, findings, initialTaint = null, callArgsOut = null) {
  const tainted = new Map(initialTaint || []);
  const opts = { sanitizers: SQL_SANITIZERS, allowNumericCast: true, includeRestRequest: true, sqlMode: true };
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const clearedVar = hasStrictInArrayClear(tokens, i);
    if (clearedVar) { tainted.delete(clearedVar); continue; }
    if (t.type === 'ident' && t.value.toLowerCase() === 'parse_str' && tokens[i + 1] && tokens[i + 1].value === '(') {
      const args = splitTopLevelArgs(tokens, i + 2, findMatchingDelim(tokens, i + 1, '(', ')'));
      const src = args[0] ? exprTaintWithMethods(args[0], tainted, taintFns, opts) : null;
      const outVar = args[1] && args[1].find((tok) => tok.type === 'var' && !SUPERGLOBALS.has(tok.value));
      if (src && outVar) tainted.set(outVar.value, src);
      continue;
    }
    if (t.type === 'var' && !SUPERGLOBALS.has(t.value) && tokens[i + 1]
        && (tokens[i + 1].value === '=' || tokens[i + 1].value === '.=' || tokens[i + 1].value === '??=')) {
      const rhs = tokens.slice(i + 2, scanExprEnd(tokens, i + 2));
      const src = isBooleanComparisonExpr(rhs) ? null : exprTaintWithMethods(rhs, tainted, taintFns, opts);
      if (src) tainted.set(t.value, src);
      else if (tokens[i + 1].value === '=') tainted.delete(t.value);
      continue;
    }
    if (callArgsOut && t.type === 'ident' && tokens[i + 1] && tokens[i + 1].value === '(') {
      const args = splitTopLevelArgs(tokens, i + 2, findMatchingDelim(tokens, i + 1, '(', ')'));
      const lower = t.value.toLowerCase();
      for (let a = 0; a < args.length; a += 1) {
        const src = exprTaintWithMethods(args[a], tainted, taintFns, opts);
        if (src) callArgsOut.push({ callee: lower, argIdx: a, src });
      }
    }
    const dbCall = matchDbSinkCall(tokens, i);
    if (dbCall) {
      const args = splitTopLevelArgs(tokens, dbCall.openIdx + 1, findMatchingDelim(tokens, dbCall.openIdx, '(', ')'));
      const queryArg = args[0] || [];
      const src = exprTaintWithMethods(queryArg, tainted, taintFns, opts);
      const looksSql = dbCall.receiver !== '$db' || WP_SPECIFIC_SINKS.has(dbCall.sink.toLowerCase())
        || queryArg.some((tok) => tok.type === 'string' && SQL_VERB_RE.test(tok.value));
      if (src && looksSql && !hasFindingAt(findings, 'wp-php:wpdb-sqli', dbCall.line)) {
        findings.push({
          rule: 'wp-php:wpdb-sqli', severity: 'error', line: dbCall.line,
          message: `Untrusted input (${src}) reaches ${dbCall.receiver}->${dbCall.sink}() without $wpdb->prepare() or strict sanitization`,
          suggestion: 'Use $wpdb->prepare() for values and a strict in_array(..., true) allowlist for SQL identifiers.',
        });
      }
    }
  }
}

function analyzePhpAuthAndSqli(tokens, namedFns, taintReturningFns, findings) {
  const tokList = Array.isArray(tokens) ? tokens : tokenizePhp(String(tokens || ''));
  const authTaintFns = collectStrictAuthTaintMethods(namedFns);
  // SQL sinks read helpers that return request data under the SQL sanitizers (esc_sql, absint, ...).
  // The identity prover's set above treats none of them as clean, so a method that esc_sql()s its
  // input read as tainted and every `$wpdb->get_results( $wpdb->prepare( $query ) )` beside it fired.
  const allSqlTaintFns = new Set([...taintReturningFns, ...collectStrictAuthTaintMethods(namedFns, SQL_TAINT_OPTS)]);
  const identityFilterFns = new Set();
  for (let i = 0; i < tokList.length; i += 1) {
    const t = tokList[i];
    if (t.type !== 'ident' || t.value.toLowerCase() !== 'add_filter' || !tokList[i + 1] || tokList[i + 1].value !== '(') continue;
    const args = splitTopLevelArgs(tokList, i + 2, findMatchingDelim(tokList, i + 1, '(', ')'));
    const hookTok = args[0] && args[0][0];
    if (!hookTok || hookTok.type !== 'string' || !IDENTITY_HOOKS.has(hookTok.value.toLowerCase())) continue;
    const cb = resolveHookCallback(args[1] || [], namedFns);
    if (!cb) continue;
    identityFilterFns.add(cb.name);
    analyzeIdentitySwitchBody(cb.name, cb.bodyTokens, authTaintFns, findings, true);
  }
  for (const fn of namedFns.values()) {
    if (!identityFilterFns.has(fn.name)) {
      analyzeIdentitySwitchBody(fn.name, fn.bodyTokens, authTaintFns, findings, IDENTITY_FN_RE.test(fn.name));
    }
  }
  const callEdges = [];
  analyzeSqlSlice(tokensOutsideFunctions(tokList, namedFns), allSqlTaintFns, findings, null, callEdges);
  for (const fn of namedFns.values()) analyzeSqlSlice(fn.bodyTokens, allSqlTaintFns, findings, fn.seedTaint || null, callEdges);
  const fnByLower = new Map([...namedFns.values()].map((fn) => [fn.name.toLowerCase(), fn]));
  const paramSeeds = new Map();
  for (const edge of callEdges) {
    const callee = fnByLower.get(edge.callee);
    if (!callee || edge.argIdx >= callee.params.length) continue;
    if (!paramSeeds.has(callee.name)) paramSeeds.set(callee.name, new Map(callee.seedTaint || []));
    paramSeeds.get(callee.name).set(callee.params[edge.argIdx], edge.src);
  }
  for (const [fnName, seedMap] of paramSeeds.entries()) {
    analyzeSqlSlice(namedFns.get(fnName).bodyTokens, allSqlTaintFns, findings, seedMap, null);
  }
}

module.exports = { analyzePhpAuthAndSqli };
