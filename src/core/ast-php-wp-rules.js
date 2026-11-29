'use strict';

/**
 * Generalizable WordPress / PHP AST/CFG Security Rules (`ast-php-wp-rules.js`).
 *
 * Pure token-tree & order-sensitive control-flow analyses (zero regex over raw
 * source text):
 *   1. `wp-php:unauth-state-mutation` — Detects missing capability/nonce/crypto
 *      authorization before privileged sinks driven by untrusted input:
 *        (a) session/auth hijack (`wp_set_current_user`, `wp_set_auth_cookie`),
 *        (b) tainted option-name writes (`update_option`, `delete_option`),
 *        (c) `is_admin()`-only file deletion/read/write (`unlink`,
 *            `file_put_contents`, `file_get_contents`) without `basename` /
 *            `sanitize_file_name`.
 *   2. `wp-php:xss-echo` — Detects unescaped superglobal data flowing into
 *      `echo` / `<?=` / `print` / `printf` without WordPress/PHP output escaping.
 *   3. `wp-php:loose-in-array-guard` — Detects non-strict `in_array($k, $list)`
 *      early-return allowlist guards (missing `true` 3rd arg) before `$wpdb` ops.
 */

const { flagsForFunction, flagGuardCover, allowlistCover } = require('./ast-php-wp-authz');
const {
  SUPERGLOBALS,
  findMatchingDelim,
  splitTopLevelArgs,
  scanExprEnd,
  exprTaintSource,
  isBooleanComparisonExpr,
} = require('./ast-php-taint');

const AUTH_GUARD_FNS = new Set([
  'current_user_can', 'user_can', 'is_super_admin',
  'wp_verify_nonce', 'check_ajax_referer', 'check_admin_referer',
  'wp_authenticate', 'wp_check_password', 'check_password_reset_key',
  'hash_equals', 'auth_redirect', 'password_verify',
  'openssl_verify', 'wp_verify_application_password',
]);
const AUTH_GUARD_NAME_RE = /(?:verify_nonce|check_nonce|check_.*_referer|check_.*_permission|permissions_check|verify_request|validate_request|verify_?token|check_?auth)/i;
const COOKIE_VALIDATOR_FNS = new Set(['wp_validate_auth_cookie', 'validatecookielogin', 'validate_cookie', 'validate_auth_cookie']);
const SESSION_SAFE_CTX_FNS = new Set(['wp_create_user', 'wp_insert_user']);
const ROLE_CAP_MUTATORS = new Set(['set_role', 'add_role', 'add_cap']);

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

const PATH_SANITIZERS = new Set(['basename', 'sanitize_file_name', 'sanitize_key', 'intval', 'absint']);
const AUTH_HIJACK_SINKS = new Set([
  'wp_set_current_user', 'set_current_user', 'wp_set_auth_cookie', 'wp_generate_auth_cookie',
  'wp_update_user', 'wp_set_password', 'reset_password',
]);
const OPTION_KEY_SINKS = new Set(['update_option', 'delete_option', 'update_site_option']);
const FILE_SINKS = new Set(['unlink', 'file_put_contents', 'file_get_contents', 'readfile']);
const INCLUDE_SINKS = new Set(['include', 'include_once', 'require', 'require_once']);
const CMD_SINKS = new Set(['exec', 'shell_exec', 'system', 'passthru', 'proc_open', 'popen']);
const SHELL_SANITIZERS = new Set(['escapeshellarg', 'escapeshellcmd', 'intval', 'absint', 'sanitize_key']);
const WPDB_OPS = new Set(['query', 'get_results', 'get_var', 'get_row', 'get_col', 'insert', 'update', 'delete', 'replace']);
const EXIT_KEYWORDS = new Set(['return', 'die', 'exit', 'wp_die', 'throw']);
const LITERAL_WORDS = new Set(['true', 'false', 'null']);
const LITERAL_PUNCT = new Set(['.', '(', ')', '[', ']', ',', '-']);

function isAuthGuardCall(tokens, idx) {
  const t = tokens[idx];
  if (!t || t.type !== 'ident' || !tokens[idx + 1] || tokens[idx + 1].value !== '(') return false;
  const lower = t.value.toLowerCase();
  return AUTH_GUARD_FNS.has(lower) || AUTH_GUARD_NAME_RE.test(lower);
}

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

function analyzePhpUnauthMutationsInFn(fn, taintReturningFns, findings, fileHasPermissionsCheck, authz) {
  const tokens = fn.bodyTokens;
  const rawTainted = new Map();
  const restTainted = new Map();
  const paramTainted = new Map();
  for (const p of fn.params || []) paramTainted.set(p, `param:${p}`);
  const pathTainted = new Map();
  const rawOpts = { sanitizers: COOKIE_VALIDATOR_FNS, allowNumericCast: false };
  const restOpts = { sanitizers: COOKIE_VALIDATOR_FNS, allowNumericCast: false, includeRestRequest: true };
  const pathOpts = { sanitizers: PATH_SANITIZERS, allowNumericCast: true };
  const cmdOpts = { sanitizers: SHELL_SANITIZERS, allowNumericCast: true };
  const cmdTainted = new Map();
  // A REST handler registered only with a real permission_callback runs after WordPress authorized it.
  let hasAuthGuard = Boolean(authz && authz.guardedCallbacks.has(fn.name));
  const flagCover = flagGuardCover(tokens, flagsForFunction(tokens, authz ? authz.flagVars : new Set()));
  const allow = allowlistCover(tokens, (expr) => Boolean(exprTaintSource(expr, rawTainted, taintReturningFns, rawOpts)));
  const pathMapAt = (idx) => {
    const vars = allow.varsAt(idx);
    if (vars.size === 0) return pathTainted;
    const m = new Map(pathTainted);
    for (const v of vars) m.delete(v);
    return m;
  };
  let hasSessionSafeCtx = false;
  let sawIsAdmin = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const guarded = hasAuthGuard || flagCover.covers(i);
    if (isAuthGuardCall(tokens, i)) { hasAuthGuard = true; continue; }
    if (t.type === 'ident' && SESSION_SAFE_CTX_FNS.has(t.value.toLowerCase()) && tokens[i + 1] && tokens[i + 1].value === '(') {
      hasSessionSafeCtx = true;
    }
    if (t.type === 'ident' && t.value.toLowerCase() === 'is_admin' && tokens[i + 1] && tokens[i + 1].value === '(') {
      sawIsAdmin = true;
      continue;
    }
    if (t.type === 'ident' && t.value.toLowerCase() === 'foreach' && tokens[i + 1] && tokens[i + 1].value === '(') {
      const closeParen = findMatchingDelim(tokens, i + 1, '(', ')');
      let asIdx = -1;
      for (let j = i + 2; j < closeParen; j += 1) {
        if (tokens[j].type === 'ident' && tokens[j].value.toLowerCase() === 'as') { asIdx = j; break; }
      }
      if (asIdx > i + 2) {
        const iter = tokens.slice(i + 2, asIdx);
        const sRaw = exprTaintSource(iter, rawTainted, taintReturningFns, rawOpts);
        const sRest = exprTaintSource(iter, restTainted, taintReturningFns, restOpts);
        const sPath = exprTaintSource(iter, pathTainted, taintReturningFns, pathOpts);
        for (let k = asIdx + 1; k < closeParen; k += 1) {
          if (tokens[k].type === 'var' && !SUPERGLOBALS.has(tokens[k].value)) {
            if (sRaw) rawTainted.set(tokens[k].value, sRaw);
            if (sRest) restTainted.set(tokens[k].value, sRest);
            if (sPath) pathTainted.set(tokens[k].value, sPath);
            if (flagCover.covers(i)) for (const m of [rawTainted, restTainted, paramTainted, pathTainted, cmdTainted]) m.delete(tokens[k].value);
          }
        }
      }
      continue;
    }

    if (trackAssignment(tokens, i, rawTainted, taintReturningFns, rawOpts)) {
      trackAssignment(tokens, i, restTainted, taintReturningFns, restOpts);
      trackAssignment(tokens, i, paramTainted, taintReturningFns, restOpts);
      trackAssignment(tokens, i, pathTainted, taintReturningFns, pathOpts);
      trackAssignment(tokens, i, cmdTainted, taintReturningFns, cmdOpts);
      // A value assigned on a path a verifier already authorized is not attacker-chosen here.
      if (flagCover.covers(i)) for (const m of [rawTainted, restTainted, paramTainted, pathTainted, cmdTainted]) m.delete(t.value);
      continue;
    }

    if (t.type === 'ident' && INCLUDE_SINKS.has(t.value.toLowerCase())) {
      const end = scanExprEnd(tokens, i + 1);
      const incSrc = exprTaintSource(tokens.slice(i + 1, end), pathMapAt(i), taintReturningFns, pathOpts);
      if (incSrc) {
        findings.push({
          rule: 'wp-php:unauth-state-mutation',
          severity: 'error',
          line: t.line,
          message: `Untrusted input (${incSrc}) reaches PHP ${t.value} file inclusion in ${fn.name}() without path validation`,
          suggestion: 'Use an explicit allowlist or basename() with a pinned directory before including files.',
        });
      }
      continue;
    }

    if (!guarded && t.type === 'var' && tokens[i + 1] && tokens[i + 1].value === '->'
        && tokens[i + 2] && tokens[i + 2].type === 'ident' && ROLE_CAP_MUTATORS.has(tokens[i + 2].value.toLowerCase())
        && tokens[i + 3] && tokens[i + 3].value === '(') {
      const closeM = findMatchingDelim(tokens, i + 3, '(', ')');
      const mArgs = splitTopLevelArgs(tokens, i + 4, closeM);
      const roleSrc = exprTaintSource(mArgs[0] || [], restTainted, taintReturningFns, restOpts)
        || exprTaintSource([t], restTainted, taintReturningFns, restOpts);
      if (roleSrc) {
        findings.push({
          rule: 'wp-php:unauth-state-mutation',
          severity: 'error',
          line: t.line,
          message: `Untrusted input (${roleSrc}) reaches ${t.value}->${tokens[i + 2].value}() in ${fn.name}() without prior authorization`,
          suggestion: 'Enforce current_user_can("promote_users") and wp_verify_nonce() before modifying user roles or capabilities.',
        });
      }
      continue;
    }

    if (guarded || hasAuthGuard || t.type !== 'ident' || !tokens[i + 1] || tokens[i + 1].value !== '(') continue;
    const lower = t.value.toLowerCase();
    const closeParen = findMatchingDelim(tokens, i + 1, '(', ')');
    const args = splitTopLevelArgs(tokens, i + 2, closeParen);

    if (CMD_SINKS.has(lower) && args[0]) {
      const cmdSrc = exprTaintSource(args[0], cmdTainted, taintReturningFns, cmdOpts);
      if (cmdSrc) {
        findings.push({
          rule: 'wp-php:unauth-state-mutation',
          severity: 'error',
          line: t.line,
          message: `Untrusted input (${cmdSrc}) reaches OS command sink ${t.value}() in ${fn.name}() without escapeshellarg()`,
          suggestion: 'Avoid shell execution or escape every dynamic argument with escapeshellarg().',
        });
      }
      continue;
    }

    // (a) Auth / session hijack without prior auth/nonce/password check
    if (AUTH_HIJACK_SINKS.has(lower) && args[0]) {
      const isDirectSession = lower === 'wp_set_current_user' || lower === 'set_current_user'
        || lower === 'wp_set_auth_cookie' || lower === 'wp_generate_auth_cookie';
      if (isDirectSession || !fileHasPermissionsCheck) {
        const checkArgs = (lower === 'wp_set_current_user' || lower === 'set_current_user' || lower === 'wp_set_password' || lower === 'reset_password')
          ? args.slice(0, 2) : args.slice(0, 1);
        let src = null;
        for (const a of checkArgs) {
          src = exprTaintSource(a, restTainted, taintReturningFns, restOpts)
            || (isDirectSession && !hasSessionSafeCtx
              ? (exprTaintSource(a, paramTainted, taintReturningFns, restOpts)
                || (fn.name === '<top-level>' && a.some((tok) => tok.type === 'var') ? a.find((tok) => tok.type === 'var').value : null))
              : null);
          if (src) break;
        }
        if (src) {
          findings.push({
            rule: 'wp-php:unauth-state-mutation',
            severity: 'error',
            line: t.line,
            message: `Untrusted input (${src}) reaches ${t.value}() in ${fn.name}() without prior authentication or capability verification`,
            suggestion: 'Verify credentials, cryptographic reset keys, or current_user_can() before calling wp_set_current_user()/wp_set_auth_cookie().',
          });
        }
      }
      continue;
    }

    // (b) Tainted option / user-meta / post / user write without prior capability/nonce/key check
    if (OPTION_KEY_SINKS.has(lower) && args[0]) {
      const keySrc = exprTaintSource(args[0], rawTainted, taintReturningFns, rawOpts);
      const valSrc = (!fileHasPermissionsCheck && args[1])
        ? exprTaintSource(args[1], restTainted, taintReturningFns, restOpts)
        : null;
      if (keySrc || valSrc) {
        findings.push({
          rule: 'wp-php:unauth-state-mutation',
          severity: 'error',
          line: t.line,
          message: `Untrusted input (${keySrc || valSrc}) reaches ${t.value}() inside ${fn.name}() without prior capability or nonce verification`,
          suggestion: 'Verify current_user_can() and check_ajax_referer()/wp_verify_nonce() before mutating WordPress options.',
        });
      }
      continue;
    }
    if ((lower === 'update_user_meta' || lower === 'update_post_meta') && args.length >= 2 && !fileHasPermissionsCheck) {
      const argSrc = exprTaintSource(args[0], restTainted, taintReturningFns, restOpts)
        || exprTaintSource(args[1], restTainted, taintReturningFns, restOpts)
        || (args[2] ? exprTaintSource(args[2], restTainted, taintReturningFns, restOpts) : null);
      if (argSrc) {
        findings.push({
          rule: 'wp-php:unauth-state-mutation',
          severity: 'error',
          line: t.line,
          message: `Untrusted input (${argSrc}) reaches ${t.value}() in ${fn.name}() without prior capability or nonce verification`,
          suggestion: 'Verify current_user_can() and wp_verify_nonce() before mutating user or post metadata.',
        });
      }
      continue;
    }
    if ((lower === 'wp_delete_user' || lower === 'wp_delete_post' || lower === 'wp_insert_post' || lower === 'wp_update_post')
        && args[0] && !fileHasPermissionsCheck) {
      const idSrc = exprTaintSource(args[0], restTainted, taintReturningFns, restOpts);
      if (idSrc) {
        findings.push({
          rule: 'wp-php:unauth-state-mutation',
          severity: 'error',
          line: t.line,
          message: `Untrusted input (${idSrc}) reaches ${t.value}() in ${fn.name}() without prior capability or nonce verification`,
          suggestion: 'Verify current_user_can() and check_ajax_referer()/wp_verify_nonce() before mutating users or posts.',
        });
      }
      continue;
    }

    // (d) Unsafe deserialization / dynamic code execution from untrusted input
    if ((lower === 'unserialize' || lower === 'eval') && args[0]) {
      const src = exprTaintSource(args[0], rawTainted, taintReturningFns, rawOpts);
      if (src) {
        findings.push({
          rule: 'wp-php:unauth-state-mutation',
          severity: 'error',
          line: t.line,
          message: `Untrusted input (${src}) reaches ${t.value}() in ${fn.name}()`,
          suggestion: 'Never pass untrusted request input into unserialize() or eval(); use json_decode() instead.',
        });
      }
      continue;
    }

    // (c) Unauthenticated / is_admin()-only file deletion/write/read from request input
    if (((lower === 'unlink' || lower === 'file_put_contents') && !fileHasPermissionsCheck || (sawIsAdmin && FILE_SINKS.has(lower))) && args[0]) {
      const pathSrc = exprTaintSource(args[0], pathMapAt(i), taintReturningFns, pathOpts);
      if (pathSrc) {
        findings.push({
          rule: 'wp-php:unauth-state-mutation',
          severity: 'error',
          line: t.line,
          message: `${fn.name}() calls ${t.value}() on untrusted input (${pathSrc}) without current_user_can() or nonce verification`,
          suggestion: 'Enforce current_user_can() + wp_verify_nonce() and sanitize_file_name()/basename() before file operations.',
        });
      }
    }
  }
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

function fnUsesWpdb(bodyTokens) {
  for (let i = 0; i < bodyTokens.length - 2; i += 1) {
    if (bodyTokens[i].type === 'var' && bodyTokens[i].value === '$wpdb'
        && bodyTokens[i + 1].value === '->'
        && bodyTokens[i + 2].type === 'ident' && WPDB_OPS.has(bodyTokens[i + 2].value.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function analyzePhpLooseAllowlistGuards(namedFns, findings) {
  for (const fn of namedFns.values()) {
    const tokens = fn.bodyTokens;
    if (!fnUsesWpdb(tokens)) continue;
    for (let i = 0; i < tokens.length - 4; i += 1) {
      if (tokens[i].type !== 'ident' || tokens[i].value.toLowerCase() !== 'if') continue;
      if (!tokens[i + 1] || tokens[i + 1].value !== '(') continue;
      const closeCond = findMatchingDelim(tokens, i + 1, '(', ')');
      // Look for `! in_array(a, b)` (2 args, missing strict `true`) inside the if condition
      let looseLine = null;
      for (let j = i + 2; j < closeCond - 2; j += 1) {
        if (tokens[j].value === '!' && tokens[j + 1].type === 'ident'
            && tokens[j + 1].value.toLowerCase() === 'in_array'
            && tokens[j + 2] && tokens[j + 2].value === '(') {
          const closeCall = findMatchingDelim(tokens, j + 2, '(', ')');
          const args = splitTopLevelArgs(tokens, j + 3, closeCall);
          if (args.length === 2) looseLine = tokens[j + 1].line;
        }
      }
      if (!looseLine) continue;
      const bodyStart = closeCond + 1;
      let bodySlice = [];
      if (tokens[bodyStart] && tokens[bodyStart].value === '{') {
        const closeBrace = findMatchingDelim(tokens, bodyStart, '{', '}');
        bodySlice = tokens.slice(bodyStart + 1, closeBrace);
      } else {
        const end = scanExprEnd(tokens, bodyStart);
        bodySlice = tokens.slice(bodyStart, end);
      }
      const exits = bodySlice.some((tok) => tok.type === 'ident' && EXIT_KEYWORDS.has(tok.value.toLowerCase()));
      if (exits) {
        findings.push({
          rule: 'wp-php:loose-in-array-guard',
          severity: 'error',
          line: looseLine,
          message: `Non-strict in_array() allowlist guard in ${fn.name}() before $wpdb operation is bypassable via PHP type juggling`,
          suggestion: 'Pass strict=true as the third argument: in_array($value, $allowed, true).',
        });
      }
    }
  }
}

function collectTopLevelLeadingTokens(tokens) {
  for (let i = 0; i < tokens.length - 2; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i].value.toLowerCase() === 'function' && tokens[i + 1].type === 'ident') {
      return tokens.slice(0, i);
    }
  }
  return tokens;
}

function analyzeWordPressExtendedRules(tokens, namedFns, taintReturningFns, findings, ajaxFlaggedFns = new Set(), authz = null, topLevelTokens = tokens) {
  const fileHasPermissionsCheck = [...namedFns.keys()].some((k) => /permissions?_check/i.test(k));
  for (const fn of namedFns.values()) {
    if (!ajaxFlaggedFns.has(fn.name)) {
      analyzePhpUnauthMutationsInFn(fn, taintReturningFns, findings, fileHasPermissionsCheck, authz);
    }
    analyzePhpXssInSlice(fn.bodyTokens, taintReturningFns, findings);
  }
  const leading = collectTopLevelLeadingTokens(tokens);
  if (leading.length > 0) {
    analyzePhpUnauthMutationsInFn({ name: '<top-level>', params: [], bodyTokens: leading }, taintReturningFns, findings, false, authz);
  }
  // Named function bodies were each analysed above with their own state; running them again inside the
  // whole-file pass lets one method's `$query = ...` taint a different method's parameter of the same name.
  analyzePhpXssInSlice(topLevelTokens, taintReturningFns, findings);
  analyzePhpLooseAllowlistGuards(namedFns, findings);
}

module.exports = { analyzeWordPressExtendedRules };
