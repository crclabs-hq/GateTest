'use strict';

/**
 * Zero-Dependency PHP AST/CFG WordPress Security Prover (`ast-php.js`).
 *
 * Performs structural token-tree & intra-/inter-procedural dataflow analysis over
 * PHP WordPress plugins, themes, and custom backends with ZERO regex hacks:
 *   1. `wp-php:wpdb-sqli` — Tracks untrusted PHP superglobals (`$_GET`, `$_POST`,
 *      `$_REQUEST`, `$_COOKIE`), HTTP header sources, `foreach` loop bindings,
 *      assignments, `.` concatenation, and double-quoted/heredoc interpolation
 *      into `$wpdb->query/get_results/get_var/get_row/get_col` without
 *      `$wpdb->prepare()` or numeric/SQL sanitization (`intval`, `absint`, `esc_sql`).
 *   2. `wp-php:untrusted-define` — Flags untrusted HTTP headers or request input
 *      flowing into `define('CONST', $tainted)` without validation.
 *   3. `wp-php:unauth-ajax-mutation` — Flags `add_action('wp_ajax_nopriv_*', ...)`
 *      handlers that mutate WordPress state without `wp_verify_nonce`,
 *      `check_ajax_referer`, or `current_user_can`.
 *   4. `wp-php:rest-open-permission-callback` — Flags `register_rest_route(...)`
 *      using `'permission_callback' => '__return_true'` on mutating HTTP methods.
 *   5. `wp-php:plugin-update-backdoor-diff` — Compares two plugin versions and
 *      flags newly injected obfuscated execution or hidden admin creation.
 */

const { tokenizePhp } = require('./ast-php-lexer');
const {
  SUPERGLOBALS,
  findMatchingDelim,
  findMatchingDelimExact,
  splitTopLevelArgs,
  tokensOutsideFunctions,
  analyzePhpTaintInSlice,
  collectTaintReturningFunctions,
} = require('./ast-php-taint');
const { analyzeWordPressExtendedRules } = require('./ast-php-wp-rules');
const { analyzePhpAuthAndSqli } = require('./ast-php-auth-sqli');
const { analyzePhpWpSurfaces } = require('./ast-php-wp-surfaces');
const { collectNonceFlagVars, collectRestGuardedCallbacks, isPhpTestContent, seedGlobalTaint } = require('./ast-php-wp-authz');

// Rules whose false positives test code produces; every other rule (backdoor and malware indicators included) always runs.
const TEST_CODE_QUIET_RULES = new Set(['wp-php:unauth-state-mutation', 'wp-php:xss-echo', 'wp-php:wpdb-sqli']);

const AUTH_GUARDS = new Set([
  'wp_verify_nonce', 'check_ajax_referer', 'check_admin_referer', 'current_user_can',
  'wp_validate_auth_cookie', 'wp_authenticate', 'wp_authenticate_username_password',
  'wp_authenticate_email_password', 'wp_authenticate_application_password', 'wp_signon',
  'wp_check_password', 'check_password_reset_key', 'password_verify', 'hash_equals',
  'hash_hmac', 'openssl_verify', 'sodium_crypto_sign_verify_detached', 'verify_signature',
  'verifycallback', 'is_user_logged_in',
]);
const STATE_MUTATORS = new Set([
  'update_option', 'delete_option', 'add_option', 'update_site_option',
  'wp_insert_post', 'wp_update_post', 'wp_delete_post',
  'wp_insert_user', 'wp_update_user', 'wp_create_user', 'wp_delete_user',
  'wp_set_current_user', 'wp_set_auth_cookie', 'reset_password', 'wp_set_password',
  'update_user_meta', 'update_post_meta', 'file_put_contents', 'unlink',
]);
const WPDB_MUTATORS = new Set(['query', 'insert', 'update', 'delete', 'replace']);
const MUTATING_HTTP_RE = /\b(?:POST|PUT|PATCH|DELETE|CREATABLE|EDITABLE|DELETABLE|ALLMETHODS)\b/i;
const REST_OPEN_RULES = new Set(['wp-php:rest-open-permission-callback', 'wp-php:rest-open-mutating-route']);
const SENSITIVE_REST_ROUTE_RE = /(?:^|[/._-])(?:users?|user[_-]?info|currentuser|profile|account|checkout|orders?|customers?|admin|settings?|config|auth|login|signin|sign[_-]?in|signup|sign[_-]?up|token|jwt|cookie|session|nonce|otp|password|reset|payment|export|backup|delete|update|create|register|cart|address|billing|shipping|wallet|points?|membership|subscription|invoice|download|upload|file|role|permission|secret|webhook|sync|import|migrate|logs?|private|internal|dashboard|report|email|mail|verify|confirm|activate|deactivate|revoke|refresh|impersonate|switch|vendor|seller|affiliate|payout|withdraw|refund|booking|ticket|message|chat|inbox|notification)(?:$|[/._-])/i;

function collectNamedFunctions(tokens) {
  const fns = new Map();
  for (let i = 0; i < tokens.length - 3; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i].value.toLowerCase() === 'function' && tokens[i + 1].type === 'ident') {
      const name = tokens[i + 1].value;
      const openParen = i + 2;
      if (!tokens[openParen] || tokens[openParen].value !== '(') continue;
      const closeParen = findMatchingDelim(tokens, openParen, '(', ')');
      const params = [];
      for (let p = openParen + 1; p < closeParen; p += 1) {
        if (tokens[p].type === 'var') params.push(tokens[p].value);
      }
      let braceIdx = closeParen + 1;
      while (braceIdx < tokens.length && tokens[braceIdx].value !== '{' && tokens[braceIdx].value !== ';') {
        braceIdx += 1;
      }
      if (tokens[braceIdx] && tokens[braceIdx].value === '{') {
        const closeBrace = findMatchingDelim(tokens, braceIdx, '{', '}');
        fns.set(name, {
          name,
          line: tokens[i].line,
          params,
          bodyStart: braceIdx + 1,
          bodyEnd: closeBrace,
          bodyTokens: tokens.slice(braceIdx + 1, closeBrace),
        });
      }
    }
  }
  return fns;
}

const PERM_AUTH_CALL_RE = /(?:current_user_can|user_can|is_super_admin|is_user_logged_in|wp_verify_nonce|check_ajax_referer|check_admin_referer|wp_validate_auth_cookie|wp_authenticate|wp_check_password|hash_equals|password_verify|openssl_verify|apply_filters|permission|auth|verify|validate|check_?)/i;

function fnAlwaysReturnsTrue(bodyTokens) {
  if (!bodyTokens || bodyTokens.length === 0) return false;
  let hasReturnTrue = false;
  let hasNonTrivialReturn = false;
  for (let i = 0; i < bodyTokens.length; i += 1) {
    const t = bodyTokens[i];
    if (t.type === 'ident') {
      const lower = t.value.toLowerCase();
      if (lower === 'parent' || lower === 'self' || lower === 'static') return false;
      if (PERM_AUTH_CALL_RE.test(lower) && bodyTokens[i + 1] && bodyTokens[i + 1].value === '(') return false;
      if (lower === 'return') {
        const next = bodyTokens[i + 1];
        if (next && next.type === 'ident' && next.value.toLowerCase() === 'true') {
          hasReturnTrue = true;
        } else if (next && next.type === 'ident' && (next.value.toLowerCase() === 'false' || next.value.toLowerCase() === 'new')) {
          continue;
        } else if (next && (next.value === '!' || (next.type === 'ident' && (next.value.toLowerCase() === 'isset' || next.value.toLowerCase() === 'empty')))) {
          hasReturnTrue = true;
        } else {
          hasNonTrivialReturn = true;
        }
      }
    }
  }
  return hasReturnTrue && !hasNonTrivialReturn;
}

const AUTH_GUARD_HELPER_RE = /^(?:verify_nonce|check_nonce|verify_ajax_nonce|check_ajax_nonce|verify_csrf|verify_signature|verify_permission|check_permission)/i;

function bodyHasAuthGuard(bodyTokens) {
  for (let i = 0; i < bodyTokens.length; i += 1) {
    if (bodyTokens[i].type !== 'ident') continue;
    const lower = bodyTokens[i].value.toLowerCase();
    if (AUTH_GUARDS.has(lower)) return true;
    if (AUTH_GUARD_HELPER_RE.test(lower) && bodyTokens[i + 1] && bodyTokens[i + 1].value === '(') return true;
  }
  return false;
}

function findFirstStateMutation(bodyTokens) {
  for (let i = 0; i < bodyTokens.length; i += 1) {
    const t = bodyTokens[i];
    if (t.type === 'ident' && STATE_MUTATORS.has(t.value.toLowerCase()) && bodyTokens[i + 1] && bodyTokens[i + 1].value === '(') {
      return { name: t.value, line: t.line };
    }
    if (
      t.type === 'var' && t.value === '$wpdb'
      && bodyTokens[i + 1] && bodyTokens[i + 1].value === '->'
      && bodyTokens[i + 2] && bodyTokens[i + 2].type === 'ident' && WPDB_MUTATORS.has(bodyTokens[i + 2].value.toLowerCase())
    ) {
      return { name: `$wpdb->${bodyTokens[i + 2].value}`, line: t.line };
    }
  }
  return null;
}

const PERM_CHECK_METHOD_RE = /(?:permissions?_?(?:check|callback)|check_?(?:api_?|user_?|admin_?|rest_?)?permissions?|allow_?access|is_?allowed|can_?access)$/i;

function extractRestRouteConfigs(configArg) {
  if (!configArg || configArg.length === 0) return [];
  // Detect outer wrapper array(...) or [...]
  let inner = configArg;
  let openIdx = -1;
  let outerComplete = false;
  if (configArg[0].type === 'ident' && configArg[0].value.toLowerCase() === 'array' && configArg[1] && configArg[1].value === '(') {
    openIdx = 1;
    const exactClose = findMatchingDelimExact(configArg, 1, '(', ')');
    outerComplete = exactClose >= 0;
    const closeIdx = exactClose >= 0 ? exactClose : configArg.length - 1;
    inner = configArg.slice(2, closeIdx);
  } else if (configArg[0].value === '[') {
    openIdx = 0;
    const exactClose = findMatchingDelimExact(configArg, 0, '[', ']');
    outerComplete = exactClose >= 0;
    const closeIdx = exactClose >= 0 ? exactClose : configArg.length - 1;
    inner = configArg.slice(1, closeIdx);
  }
  if (openIdx < 0) return [{ tokens: configArg, complete: false }];
  const entries = splitTopLevelArgs(inner, 0, inner.length);
  const subConfigs = [];
  for (const e of entries) {
    if (e.length >= 3 && e[0].type === 'ident' && e[0].value.toLowerCase() === 'array' && e[1].value === '(') {
      const exactC = findMatchingDelimExact(e, 1, '(', ')');
      const c = exactC >= 0 ? exactC : e.length - 1;
      subConfigs.push({ tokens: e.slice(2, c), complete: exactC >= 0 });
    } else if (e.length >= 2 && e[0].value === '[') {
      const exactC = findMatchingDelimExact(e, 0, '[', ']');
      const c = exactC >= 0 ? exactC : e.length - 1;
      subConfigs.push({ tokens: e.slice(1, c), complete: exactC >= 0 });
    }
  }
  if (subConfigs.length > 0) return subConfigs;
  return [{ tokens: inner, complete: outerComplete }];
}

function analyzeWordPressHooksAndRest(tokens, namedFns, findings) {
  const ajaxFlaggedFns = new Set();
  const referencedPermFns = new Set();
  const varPermRefs = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'var' && tokens[i + 1] && tokens[i + 1].value === '=') {
      let end = i + 2;
      while (end < tokens.length && tokens[end].value !== ';') end += 1;
      for (let j = i + 2; j < end - 2; j += 1) {
        if (tokens[j].type === 'string' && tokens[j].value.toLowerCase() === 'permission_callback' && tokens[j + 1].value === '=>') {
          const ref = tokens.slice(j + 2, end).find((x) => x.type === 'string' && namedFns.has(x.value));
          if (ref) varPermRefs.set(t.value, ref.value);
        }
      }
      continue;
    }
    if (t.type !== 'ident' || !tokens[i + 1] || tokens[i + 1].value !== '(') continue;
    const fnLower = t.value.toLowerCase();

    // 1. Unauthenticated AJAX mutations: add_action('wp_ajax_nopriv_*', handler)
    if (fnLower === 'add_action') {
      const closeParen = findMatchingDelim(tokens, i + 1, '(', ')');
      const args = splitTopLevelArgs(tokens, i + 2, closeParen);
      const hookArg = args[0] && args[0][0];
      if (!hookArg || hookArg.type !== 'string'
          || (!hookArg.value.startsWith('wp_ajax_nopriv_') && !hookArg.value.startsWith('admin_post_nopriv_'))) continue;

      const handlerArg = args[1] || [];
      let handlerTokens = null;
      let handlerName = 'anonymous_closure';

      if (handlerArg.length === 1 && handlerArg[0].type === 'string' && namedFns.has(handlerArg[0].value)) {
        handlerName = handlerArg[0].value;
        handlerTokens = namedFns.get(handlerName).bodyTokens;
      } else {
        // Support array($this, 'method') and [$this, 'method'] class callbacks
        const methodStr = handlerArg.find((tok, idx) => tok.type === 'string' && idx > 0 && handlerArg[idx - 1].value === ',' && namedFns.has(tok.value));
        if (methodStr) {
          handlerName = methodStr.value;
          handlerTokens = namedFns.get(handlerName).bodyTokens;
        } else {
          const braceIdx = handlerArg.findIndex((tok) => tok.value === '{');
          if (braceIdx >= 0) {
            const closeBrace = findMatchingDelim(handlerArg, braceIdx, '{', '}');
            handlerTokens = handlerArg.slice(braceIdx + 1, closeBrace);
          }
        }
      }

      if (handlerTokens && !bodyHasAuthGuard(handlerTokens)) {
        const mutation = findFirstStateMutation(handlerTokens);
        if (mutation) {
          if (handlerName !== 'anonymous_closure') ajaxFlaggedFns.add(handlerName);
          findings.push({
            rule: 'wp-php:unauth-ajax-mutation',
            severity: 'error',
            line: t.line,
            message: `Unauthenticated hook "${hookArg.value}" (${handlerName}) mutates state via ${mutation.name}() without nonce or capability verification`,
            suggestion: 'Use wp_ajax_ (authenticated) and verify check_ajax_referer() + current_user_can() before mutating state.',
          });
        }
      }
      continue;
    }

    // 2. REST API open permission_callback on mutating methods
    if (fnLower === 'register_rest_route') {
      const exactClose = findMatchingDelimExact(tokens, i + 1, '(', ')');
      const isCompleteCall = exactClose >= 0;
      const closeParen = exactClose >= 0 ? exactClose : tokens.length - 1;
      const args = splitTopLevelArgs(tokens, i + 2, closeParen);
      const routeArg = args[1] || [];
      const routeStr = routeArg.filter((x) => x.type === 'string').map((x) => x.value).join('');
      const isSensitiveRoute = SENSITIVE_REST_ROUTE_RE.test(routeStr);
      const configArg = args[2] || [];
      if (configArg.length === 1 && configArg[0].type === 'var' && varPermRefs.has(configArg[0].value)) {
        referencedPermFns.add(varPermRefs.get(configArg[0].value));
      }
      const routeConfigs = extractRestRouteConfigs(configArg);
      for (const rc of routeConfigs) {
        const cfg = Array.isArray(rc) ? rc : rc.tokens;
        const cfgComplete = Array.isArray(rc) ? isCompleteCall : (isCompleteCall || rc.complete);
        let hasReturnTrue = false;
        let hasPermissionCallback = false;
        let hasCallback = false;
        let hasMutatingMethod = false;
        let callbackHasAuthOrStateMutation = false;
        let callbackHasAuthGuard = false;

        for (let k = 0; k < cfg.length - 2; k += 1) {
          if (cfg[k].type === 'string' && cfg[k + 1].value === '=>') {
            const key = cfg[k].value.toLowerCase();
            const valTok = cfg[k + 2];
            if (key === 'permission_callback') {
              hasPermissionCallback = true;
              const isStaticFn = valTok.type === 'ident' && valTok.value.toLowerCase() === 'static' && cfg[k + 3] && cfg[k + 3].type === 'ident';
              const fnTok = isStaticFn ? cfg[k + 3] : valTok;
              const fnStart = isStaticFn ? k + 3 : k + 2;
              if (valTok.type === 'string' && (valTok.value === '__return_true' || valTok.value === '\\__return_true')) {
                hasReturnTrue = true;
              } else if (fnTok.type === 'ident' && fnTok.value.toLowerCase() === 'function') {
                const braceIdx = cfg.slice(fnStart).findIndex((x) => x.value === '{');
                if (braceIdx >= 0) {
                  const absBrace = fnStart + braceIdx;
                  const closeBrace = findMatchingDelim(cfg, absBrace, '{', '}');
                  if (fnAlwaysReturnsTrue(cfg.slice(absBrace + 1, closeBrace))) hasReturnTrue = true;
                }
              } else if (fnTok.type === 'ident' && fnTok.value.toLowerCase() === 'fn') {
                const arrowIdx = cfg.slice(fnStart).findIndex((x) => x.value === '=>');
                if (arrowIdx >= 0 && cfg[fnStart + arrowIdx + 1] && cfg[fnStart + arrowIdx + 1].value.toLowerCase() === 'true') {
                  hasReturnTrue = true;
                }
              } else {
                let permEnd = k + 2;
                let pd = 0;
                while (permEnd < cfg.length && !(pd === 0 && cfg[permEnd].value === ',')) {
                  if (cfg[permEnd].value === '(' || cfg[permEnd].value === '[') pd += 1;
                  else if (cfg[permEnd].value === ')' || cfg[permEnd].value === ']') pd -= 1;
                  permEnd += 1;
                }
                const permNameTok = cfg.slice(k + 2, permEnd).find((x) => x.type === 'string' && namedFns.has(x.value));
                if (permNameTok) referencedPermFns.add(permNameTok.value);
                if (permNameTok && fnAlwaysReturnsTrue(namedFns.get(permNameTok.value).bodyTokens)) hasReturnTrue = true;
              }
            }
            if (key === 'callback') {
              hasCallback = true;
              let cbEnd = k + 2;
              let d = 0;
              while (cbEnd < cfg.length && !(d === 0 && cfg[cbEnd].value === ',')) {
                if (cfg[cbEnd].value === '(' || cfg[cbEnd].value === '[') d += 1;
                else if (cfg[cbEnd].value === ')' || cfg[cbEnd].value === ']') d -= 1;
                cbEnd += 1;
              }
              const cbSlice = cfg.slice(k + 2, cbEnd);
              const cbNameTok = cbSlice.find((x) => x.type === 'string' && namedFns.has(x.value));
              if (cbNameTok) {
                const cbBody = namedFns.get(cbNameTok.value).bodyTokens;
                if (bodyHasAuthGuard(cbBody)) callbackHasAuthGuard = true;
                else if (findFirstStateMutation(cbBody)) callbackHasAuthOrStateMutation = true;
              } else if (cbSlice[0] && cbSlice[0].type === 'ident' && cbSlice[0].value.toLowerCase() === 'function') {
                const cbBrace = cbSlice.findIndex((x) => x.value === '{');
                if (cbBrace >= 0) {
                  const cbClose = findMatchingDelim(cbSlice, cbBrace, '{', '}');
                  const cbBody = cbSlice.slice(cbBrace + 1, cbClose);
                  if (bodyHasAuthGuard(cbBody)) callbackHasAuthGuard = true;
                  else if (findFirstStateMutation(cbBody)) callbackHasAuthOrStateMutation = true;
                }
              }
            }
            if (key === 'methods') {
              let scanEnd = k + 2;
              let md = 0;
              while (scanEnd < cfg.length && !(md === 0 && cfg[scanEnd].value === ',')) {
                if (cfg[scanEnd].value === '(' || cfg[scanEnd].value === '[') md += 1;
                else if (cfg[scanEnd].value === ')' || cfg[scanEnd].value === ']') md -= 1;
                scanEnd += 1;
              }
              const joined = cfg.slice(k + 2, scanEnd).map((x) => x.value).join(' ');
              if (MUTATING_HTTP_RE.test(joined)) hasMutatingMethod = true;
            }
          }
        }

        const missingPermOnRoute = cfgComplete && hasCallback && !hasPermissionCallback && !callbackHasAuthGuard
          && (hasMutatingMethod || callbackHasAuthOrStateMutation || isSensitiveRoute);
        if ((hasReturnTrue && (hasMutatingMethod || callbackHasAuthOrStateMutation || isSensitiveRoute)) || missingPermOnRoute) {
          findings.push({
            rule: 'wp-php:rest-open-permission-callback',
            severity: 'error',
            line: t.line,
            message: 'register_rest_route() exposes a mutating HTTP method with permission_callback => "__return_true"',
            suggestion: 'Enforce a capability check such as current_user_can("edit_posts") in permission_callback.',
          });
          break;
        }
      }
    }
  }
  for (const fn of namedFns.values()) {
    if (referencedPermFns.has(fn.name)) continue;
    if (PERM_CHECK_METHOD_RE.test(fn.name) && fnAlwaysReturnsTrue(fn.bodyTokens)) {
      findings.push({
        rule: 'wp-php:rest-open-permission-callback',
        severity: 'error',
        line: fn.line,
        message: `Permission callback method ${fn.name}() unconditionally returns true without capability or authentication checks`,
        suggestion: 'Enforce current_user_can() or valid session/token verification inside permission callbacks.',
      });
    }
  }
  return ajaxFlaggedFns;
}

function collectBackdoorIndicators(tokens) {
  const hits = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident') continue;
    const lower = t.value.toLowerCase();
    if ((lower === 'eval' || lower === 'assert') && tokens[i + 1] && tokens[i + 1].value === '(') {
      const closeParen = findMatchingDelim(tokens, i + 1, '(', ')');
      const inner = tokens.slice(i + 2, closeParen);
      const hasObfuscationOrInput = inner.some((tok) => (
        (tok.type === 'ident' && /^(?:base64_decode|gzinflate|gzuncompress|str_rot13|hex2bin)$/i.test(tok.value))
        || (tok.type === 'var' && SUPERGLOBALS.has(tok.value))
      ));
      if (hasObfuscationOrInput) {
        hits.push({ kind: `${lower}-dynamic-payload`, line: t.line });
      }
    } else if (lower === 'create_function' && tokens[i + 1] && tokens[i + 1].value === '(') {
      hits.push({ kind: 'create_function', line: t.line });
    } else if ((lower === 'wp_create_user' || lower === 'wp_insert_user') && tokens[i + 1] && tokens[i + 1].value === '(') {
      const closeParen = findMatchingDelim(tokens, i + 1, '(', ')');
      const hasAdmin = tokens.slice(i + 2, Math.min(tokens.length, closeParen + 25))
        .some((tok) => tok.type === 'string' && tok.value.toLowerCase() === 'administrator');
      if (hasAdmin) hits.push({ kind: 'hidden-admin-user-creation', line: t.line });
    }
  }
  return hits;
}

/**
 * Analyze a PHP/WordPress source file for AST/dataflow security vulnerabilities.
 * @param {string} source
 * @param {string} [filePath]
 * @returns {{ ok: boolean, filePath: string, findings: Array<object> }}
 */
function analyzePhpWordPress(source, filePath = 'plugin.php', ctx = {}) {
  const tokens = tokenizePhp(source);
  const namedFns = collectNamedFunctions(tokens);
  const taintReturningFns = collectTaintReturningFunctions(namedFns);
  const findings = [];
  const outside = tokensOutsideFunctions(tokens, namedFns);

  const topLevelTainted = analyzePhpTaintInSlice(outside, findings, taintReturningFns);
  seedGlobalTaint(namedFns, taintReturningFns, topLevelTainted);
  for (const fn of namedFns.values()) {
    analyzePhpTaintInSlice(fn.bodyTokens, findings, taintReturningFns, null, fn.seedTaint);
  }
  const ajaxFlaggedFns = analyzeWordPressHooksAndRest(tokens, namedFns, findings);
  const authz = {
    guardedCallbacks: collectRestGuardedCallbacks(tokens, namedFns, (ctx && ctx.capabilityFns) || new Set()),
    flagVars: new Set([...collectNonceFlagVars(tokens), ...((ctx && ctx.nonceFlagVars) || [])]),
  };
  analyzeWordPressExtendedRules(tokens, namedFns, taintReturningFns, findings, ajaxFlaggedFns, authz, outside);
  analyzePhpAuthAndSqli(tokens, namedFns, taintReturningFns, findings);
  analyzePhpWpSurfaces(tokens, namedFns, findings);

  // Deduplicate by rule + line (unifying redundant REST open-permission rules on the same line)
  const deduped = [];
  const seen = new Set();
  for (const f of findings) {
    const key = REST_OPEN_RULES.has(f.rule) ? `rest-open:${f.line}` : `${f.rule}:${f.line}:${f.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(f);
  }

  // A file the caller proved is not shipped (ctx.notShipped) AND that is a test case: quiet the three rules
  // test fixtures trip, keep everything else, and say so.
  if (ctx && ctx.notShipped === true && isPhpTestContent(tokens)) {
    const kept = deduped.filter((f) => !TEST_CODE_QUIET_RULES.has(f.rule));
    return { ok: kept.length === 0, filePath, findings: kept, skipped: 'test-code', quieted: deduped.length - kept.length };
  }
  return { ok: deduped.length === 0, filePath, findings: deduped };
}

/**
 * Diff two versions of a WordPress plugin file and detect newly introduced
 * backdoor execution or privilege-escalation patterns.
 */
function auditPhpPluginUpdateDiff(oldSource, newSource, filePath = 'plugin.php') {
  const oldCounts = new Map();
  for (const hit of collectBackdoorIndicators(tokenizePhp(oldSource))) {
    oldCounts.set(hit.kind, (oldCounts.get(hit.kind) || 0) + 1);
  }

  const newHits = collectBackdoorIndicators(tokenizePhp(newSource));
  const seenCounts = new Map();
  const findings = [];
  for (const hit of newHits) {
    const prev = seenCounts.get(hit.kind) || 0;
    seenCounts.set(hit.kind, prev + 1);
    if (prev >= (oldCounts.get(hit.kind) || 0)) {
      findings.push({
        rule: 'wp-php:plugin-update-backdoor-diff',
        severity: 'error',
        line: hit.line,
        kind: hit.kind,
        message: `Plugin update introduced suspicious backdoor construct (${hit.kind}) in ${filePath}`,
        suggestion: 'Hold the plugin update and inspect the diff for supply-chain tampering.',
      });
    }
  }

  return { ok: findings.length === 0, filePath, findings };
}

module.exports = {
  analyzePhpWordPress,
  auditPhpPluginUpdateDiff,
};
