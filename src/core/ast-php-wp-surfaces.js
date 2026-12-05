'use strict';

/** General Structural WordPress Surface AST Provers (`ast-php-wp-surfaces.js`). */

const { tokenizePhp } = require('./ast-php-lexer');
const { findMatchingDelim, findMatchingDelimExact, splitTopLevelArgs, scanExprEnd } = require('./ast-php-sources');

const MUTATING_VERBS = new Set(['POST', 'PUT', 'PATCH', 'DELETE', 'EDITABLE', 'CREATABLE', 'DELETABLE', 'ALLMETHODS']);
const PERM_AUTH_FNS = new Set([
  'current_user_can', 'user_can', 'is_super_admin', 'is_user_logged_in', 'wp_verify_nonce',
  'check_ajax_referer', 'check_admin_referer', 'wp_validate_auth_cookie', 'wp_authenticate',
  'wp_check_password', 'hash_equals', 'password_verify', 'openssl_verify', 'auth_redirect',
]);
const AUTH_HELPER_RE = /^(?:verify|check|validate)_?(?:nonce|ajax|request|auth|permission|capability|token|signature|user)/i;
const PRIVILEGED_WP_MUTATORS = new Set([
  'update_option', 'delete_option', 'add_option', 'update_site_option', 'delete_site_option',
  'wp_insert_user', 'wp_update_user', 'wp_create_user', 'wp_delete_user',
  'wp_set_auth_cookie', 'wp_set_current_user', 'set_current_user', 'wp_set_password', 'reset_password',
  'switch_theme', 'activate_plugin', 'deactivate_plugins', 'delete_plugins',
]);
const UPLOAD_SUPERGLOBALS = new Set(['$_FILES', '$_POST', '$_GET', '$_REQUEST']);
const UPLOAD_GUARD_FNS = new Set([
  'wp_handle_upload', 'wp_handle_sideload', 'wp_check_filetype',
  'wp_check_filetype_and_ext', 'media_handle_upload', 'media_handle_sideload',
]);
const EXT_EXTRACT_FNS = new Set(['pathinfo', 'mime_content_type', 'finfo_file', 'wp_get_image_mime', 'getimagesize']);
const SAFE_PATH_GENERATORS = new Set([
  'intval', 'absint', 'floatval', 'md5', 'sha1', 'hash', 'uniqid', 'wp_generate_uuid4',
  'bin2hex', 'wp_rand', 'mt_rand', 'rand', 'time', 'gmdate', 'date', 'sanitize_key',
]);
const BASENAME_FNS = new Set(['basename', 'sanitize_file_name', 'sanitize_key']);
const SAFE_STATIC_EXT_RE = /\.(?:txt|log|json|csv|md|css|jpg|jpeg|png|gif|webp|pdf|ico|bak|dat|tmp|cache)$/i;
const EXT_HINT_RE = /^(?:jpe?g|png|gif|webp|pdf|csv|txt|zip|svg|docx?|xlsx?|mp4|mp3|image\/|application\/)/i;

function emitFinding(findings, dedupRules, ruleId, line, cwe, message, suggestion) {
  if (findings.some((f) => f.line === line && (dedupRules.includes(f.rule) || dedupRules.includes(f.ruleId)))) return;
  findings.push({ rule: ruleId, ruleId, severity: 'error', line, cwe, message, suggestion });
}

function scanFunctionsAndTopLevel(tokens, existingFns) {
  const fns = existingFns || new Map();
  const topLevel = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i].value.toLowerCase() === 'function'
        && tokens[i + 1] && tokens[i + 1].type === 'ident' && tokens[i + 2] && tokens[i + 2].value === '(') {
      let braceIdx = findMatchingDelim(tokens, i + 2, '(', ')') + 1;
      while (braceIdx < tokens.length && tokens[braceIdx].value !== '{' && tokens[braceIdx].value !== ';') braceIdx += 1;
      if (tokens[braceIdx] && tokens[braceIdx].value === '{') {
        const closeBrace = findMatchingDelim(tokens, braceIdx, '{', '}');
        if (!existingFns) fns.set(tokens[i + 1].value, { name: tokens[i + 1].value, line: tokens[i].line, bodyTokens: tokens.slice(braceIdx + 1, closeBrace) });
        i = closeBrace;
        continue;
      }
    }
    topLevel.push(tokens[i]);
  }
  return { fns, topLevel };
}

function unwrapArrayTokens(arrTokens) {
  if (!arrTokens || arrTokens.length === 0) return null;
  if (arrTokens[0].type === 'ident' && arrTokens[0].value.toLowerCase() === 'array' && arrTokens[1] && arrTokens[1].value === '(') {
    const c = findMatchingDelimExact(arrTokens, 1, '(', ')');
    return arrTokens.slice(2, c >= 0 ? c : arrTokens.length);
  }
  if (arrTokens[0].value === '[') {
    const c = findMatchingDelimExact(arrTokens, 0, '[', ']');
    return arrTokens.slice(1, c >= 0 ? c : arrTokens.length);
  }
  return null;
}

function extractTopLevelKeyValues(innerTokens) {
  const map = new Map();
  for (const e of splitTopLevelArgs(innerTokens, 0, innerTokens.length)) {
    if (e.length >= 3 && e[0].type === 'string' && e[1].value === '=>') map.set(e[0].value.toLowerCase(), e.slice(2));
  }
  return map;
}

function isAlwaysTrueBody(bodyTokens) {
  if (!bodyTokens || bodyTokens.length === 0) return false;
  let sawTrue = false;
  for (let i = 0; i < bodyTokens.length; i += 1) {
    const t = bodyTokens[i];
    if (t.type !== 'ident') continue;
    const lower = t.value.toLowerCase();
    if (lower === 'parent' || lower === 'self' || lower === 'static') return false;
    if ((PERM_AUTH_FNS.has(lower) || AUTH_HELPER_RE.test(lower)) && bodyTokens[i + 1] && bodyTokens[i + 1].value === '(') return false;
    if (lower === 'return') {
      const idx = (bodyTokens[i + 1] && bodyTokens[i + 1].value === '(' && bodyTokens[i + 3] && bodyTokens[i + 3].value === ')') ? i + 4 : i + 1;
      if (bodyTokens[idx] && bodyTokens[idx].type === 'ident' && bodyTokens[idx].value.toLowerCase() === 'true') sawTrue = true;
      else return false;
    }
  }
  return sawTrue;
}

function resolveCallback(argTokens, namedFns) {
  if (!argTokens || argTokens.length === 0) return null;
  if (argTokens.length === 1 && argTokens[0].type === 'string') {
    const raw = argTokens[0].value.replace(/^\\+/, '');
    return namedFns.get(raw.includes('::') ? raw.split('::').pop() : raw) || null;
  }
  const inner = unwrapArrayTokens(argTokens);
  if (inner) {
    const mTok = (splitTopLevelArgs(inner, 0, inner.length)[1] || [])[0];
    return (mTok && mTok.type === 'string' && namedFns.get(mTok.value)) || null;
  }
  const start = (argTokens[0].type === 'ident' && argTokens[0].value.toLowerCase() === 'static') ? 1 : 0;
  const head = argTokens[start];
  if (!head || head.type !== 'ident') return null;
  const lower = head.value.toLowerCase();
  if (lower === 'function') {
    const b = argTokens.findIndex((tok, idx) => idx > start && tok.value === '{');
    return b >= 0 ? { name: 'closure', bodyTokens: argTokens.slice(b + 1, findMatchingDelim(argTokens, b, '{', '}')) } : null;
  }
  if (lower === 'fn') {
    const a = argTokens.findIndex((tok, idx) => idx > start && tok.value === '=>');
    return a >= 0 ? { name: 'arrow_fn', isArrow: true, bodyTokens: argTokens.slice(a + 1) } : null;
  }
  return null;
}

function isMutatingMethodSpec(valTokens) {
  return valTokens.some((tok) => (
    (tok.type === 'ident' && MUTATING_VERBS.has(tok.value.toUpperCase()))
    || (tok.type === 'string' && tok.value.split(/[\s,|/]+/).some((p) => MUTATING_VERBS.has(p.toUpperCase())))
  ));
}

function isOpenPermissionCallback(valTokens, namedFns) {
  if (!valTokens || valTokens.length === 0) return false;
  if (valTokens.length === 1 && valTokens[0].type === 'string' && valTokens[0].value.replace(/^\\+/, '').toLowerCase() === '__return_true') return true;
  const cb = resolveCallback(valTokens, namedFns);
  if (!cb) return false;
  if (cb.isArrow) {
    const idx = (cb.bodyTokens[0] && cb.bodyTokens[0].value === '(' && cb.bodyTokens[2] && cb.bodyTokens[2].value === ')') ? 3 : 0;
    return Boolean(cb.bodyTokens[idx] && cb.bodyTokens[idx].type === 'ident' && cb.bodyTokens[idx].value.toLowerCase() === 'true');
  }
  return isAlwaysTrueBody(cb.bodyTokens);
}

function analyzeOpenMutatingRestRoutes(tokens, namedFns, findings) {
  const arrayVars = new Map();
  for (let i = 0; i < tokens.length - 2; i += 1) {
    if (tokens[i].type === 'var' && tokens[i + 1].value === '=') {
      const rhs = tokens.slice(i + 2, scanExprEnd(tokens, i + 2));
      if (unwrapArrayTokens(rhs)) arrayVars.set(tokens[i].value, rhs);
    }
    if (tokens[i].type !== 'ident' || tokens[i].value.toLowerCase() !== 'register_rest_route' || !tokens[i + 1] || tokens[i + 1].value !== '(') continue;
    const args = splitTopLevelArgs(tokens, i + 2, findMatchingDelim(tokens, i + 1, '(', ')'));
    let cfgArg = args[2] || [];
    if (cfgArg.length === 1 && cfgArg[0].type === 'var' && arrayVars.has(cfgArg[0].value)) cfgArg = arrayVars.get(cfgArg[0].value);
    const outerInner = unwrapArrayTokens(cfgArg);
    if (!outerInner) continue;
    const subs = splitTopLevelArgs(outerInner, 0, outerInner.length).map((e) => unwrapArrayTokens(e)).filter(Boolean);
    for (const cfg of (subs.length > 0 ? subs : [outerInner])) {
      const kv = extractTopLevelKeyValues(cfg);
      if (kv.has('methods') && kv.has('permission_callback') && isMutatingMethodSpec(kv.get('methods')) && isOpenPermissionCallback(kv.get('permission_callback'), namedFns)) {
        emitFinding(findings, ['wp-php:rest-open-mutating-route', 'wp-php:rest-open-permission-callback'], 'wp-php:rest-open-mutating-route', tokens[i].line, 'CWE-862',
          'Mutating register_rest_route() endpoint uses an open permission_callback returning true unconditionally',
          'Enforce a capability check such as current_user_can() inside permission_callback.');
        break;
      }
    }
  }
}

function bodyHasAuthGuard(bodyTokens, namedFns, depth = 0) {
  for (let i = 0; i < bodyTokens.length; i += 1) {
    const t = bodyTokens[i];
    if (t.type !== 'ident' || !bodyTokens[i + 1] || bodyTokens[i + 1].value !== '(') continue;
    const lower = t.value.toLowerCase();
    if (PERM_AUTH_FNS.has(lower) || AUTH_HELPER_RE.test(lower)) return true;
    if (depth === 0 && namedFns.has(t.value) && bodyHasAuthGuard(namedFns.get(t.value).bodyTokens, namedFns, 1)) return true;
  }
  return false;
}

function findPrivilegedMutation(bodyTokens, namedFns, depth = 0) {
  for (let i = 0; i < bodyTokens.length; i += 1) {
    const t = bodyTokens[i];
    if (t.type !== 'ident' || !bodyTokens[i + 1] || bodyTokens[i + 1].value !== '(') continue;
    if (PRIVILEGED_WP_MUTATORS.has(t.value.toLowerCase())) return { name: t.value, line: t.line };
    if (depth === 0 && namedFns.has(t.value)) {
      const helper = namedFns.get(t.value);
      if (!bodyHasAuthGuard(helper.bodyTokens, namedFns, 1)) {
        const sub = findPrivilegedMutation(helper.bodyTokens, namedFns, 1);
        if (sub) return sub;
      }
    }
  }
  return null;
}

function analyzeNoprivAjaxStateMutations(tokens, namedFns, findings) {
  for (let i = 0; i < tokens.length - 2; i += 1) {
    if (tokens[i].type !== 'ident' || tokens[i].value.toLowerCase() !== 'add_action' || !tokens[i + 1] || tokens[i + 1].value !== '(') continue;
    const args = splitTopLevelArgs(tokens, i + 2, findMatchingDelim(tokens, i + 1, '(', ')'));
    const hookTok = args[0] && args[0][0];
    if (!hookTok || hookTok.type !== 'string' || !hookTok.value.startsWith('wp_ajax_nopriv_')) continue;
    const cb = resolveCallback(args[1] || [], namedFns);
    if (!cb || bodyHasAuthGuard(cb.bodyTokens, namedFns)) continue;
    const mut = findPrivilegedMutation(cb.bodyTokens, namedFns);
    if (mut) {
      emitFinding(findings, ['wp-php:nopriv-ajax-state-mutation', 'wp-php:unauth-ajax-mutation'], 'wp-php:nopriv-ajax-state-mutation', tokens[i].line, 'CWE-862',
        `Unauthenticated hook "${hookTok.value}" (${cb.name}) mutates privileged state via ${mut.name}() without capability or nonce verification`,
        'Use wp_ajax_ for privileged handlers and verify check_ajax_referer() and current_user_can() before mutating state.');
    }
  }
}

function isTmpNameFilesAccess(exprTokens, idx) {
  if (!exprTokens[idx] || exprTokens[idx].value !== '$_FILES' || !exprTokens[idx + 1] || exprTokens[idx + 1].value !== '[') return false;
  const c1 = findMatchingDelim(exprTokens, idx + 1, '[', ']');
  return Boolean(exprTokens[c1 + 1] && exprTokens[c1 + 1].value === '[' && exprTokens[c1 + 2] && exprTokens[c1 + 2].type === 'string' && exprTokens[c1 + 2].value.toLowerCase() === 'tmp_name');
}

function analyzePathExpr(exprTokens, taintedVars) {
  if (!exprTokens || exprTokens.length === 0) return { source: null, safePinned: false, hasBasename: false };
  let source = null;
  let hasBasename = false;
  const absorbVar = (name, raw) => {
    if (UPLOAD_SUPERGLOBALS.has(name)) source = source || raw;
    else if (taintedVars.has(name)) {
      const info = taintedVars.get(name);
      source = source || info.source;
      if (info.hasBasename) hasBasename = true;
    }
  };
  for (let i = 0; i < exprTokens.length; i += 1) {
    const t = exprTokens[i];
    if (t.type === 'ident' && exprTokens[i + 1] && exprTokens[i + 1].value === '(') {
      const lower = t.value.toLowerCase();
      if (SAFE_PATH_GENERATORS.has(lower)) { i = findMatchingDelim(exprTokens, i + 1, '(', ')'); continue; }
      if (BASENAME_FNS.has(lower)) { hasBasename = true; continue; }
    }
    if (t.type === 'var') {
      if (t.value === '$_FILES' && isTmpNameFilesAccess(exprTokens, i)) continue;
      absorbVar(t.value, t.value);
    } else if (t.type === 'string' && Array.isArray(t.interpolatedVars)) {
      for (const iv of t.interpolatedVars) absorbVar(iv.name, iv.raw);
    }
  }
  const last = exprTokens[exprTokens.length - 1];
  const endsSafe = Boolean(last && last.type === 'string' && SAFE_STATIC_EXT_RE.test(last.value)
    && (!last.interpolatedVars || last.interpolatedVars.length === 0 || SAFE_STATIC_EXT_RE.test(last.value.slice(last.value.lastIndexOf('}')))));
  return { source, hasBasename, safePinned: Boolean(source && hasBasename && endsSafe) };
}

function isStrictExtAllowlist(tokens, idx, sawExtExtract) {
  if (tokens[idx].type !== 'ident' || tokens[idx].value.toLowerCase() !== 'in_array' || !tokens[idx + 1] || tokens[idx + 1].value !== '(') return false;
  const args = splitTopLevelArgs(tokens, idx + 2, findMatchingDelim(tokens, idx + 1, '(', ')'));
  if (args.length < 3 || !args[2].some((tok) => tok.type === 'ident' && tok.value.toLowerCase() === 'true')) return false;
  return sawExtExtract
    || args[1].some((tok) => tok.type === 'string' && EXT_HINT_RE.test(tok.value))
    || args[0].some((tok) => tok.type === 'var' && /ext|mime|type/i.test(tok.value));
}

function analyzeFileWritesInSlice(tokens, findings) {
  const taintedVars = new Map();
  let hasExtAllowlist = false;
  let sawExtExtract = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'ident' && tokens[i + 1] && tokens[i + 1].value === '(') {
      const lower = t.value.toLowerCase();
      if (UPLOAD_GUARD_FNS.has(lower) || isStrictExtAllowlist(tokens, i, sawExtExtract) || (sawExtExtract && lower === 'array_key_exists')) hasExtAllowlist = true;
      else if (EXT_EXTRACT_FNS.has(lower)) sawExtExtract = true;
    }
    if (t.type === 'var' && !UPLOAD_SUPERGLOBALS.has(t.value) && tokens[i + 1]
        && (tokens[i + 1].value === '=' || tokens[i + 1].value === '.=' || tokens[i + 1].value === '??=')) {
      const info = analyzePathExpr(tokens.slice(i + 2, scanExprEnd(tokens, i + 2)), taintedVars);
      if (info.source && !info.safePinned) taintedVars.set(t.value, info);
      else if (tokens[i + 1].value === '=') taintedVars.delete(t.value);
      continue;
    }
    if (hasExtAllowlist || t.type !== 'ident' || !tokens[i + 1] || tokens[i + 1].value !== '(') continue;
    const lower = t.value.toLowerCase();
    if (lower !== 'move_uploaded_file' && lower !== 'file_put_contents') continue;
    const args = splitTopLevelArgs(tokens, i + 2, findMatchingDelim(tokens, i + 1, '(', ')'));
    const destArg = lower === 'move_uploaded_file' ? args[1] : args[0];
    if (!destArg || args.length < 2) continue;
    const info = analyzePathExpr(destArg, taintedVars);
    if (info.source && !info.safePinned) {
      emitFinding(findings, ['wp-php:arbitrary-file-write'], 'wp-php:arbitrary-file-write', t.line, 'CWE-434',
        `Unvalidated user-controlled filename/path (${info.source}) reaches ${t.value}() without extension allowlisting`,
        'Use wp_handle_upload() or validate extensions with wp_check_filetype_and_ext() / strict in_array($ext, $allowed, true) plus basename().');
    }
  }
}

function analyzePhpWpSurfaces(sourceOrTokens, namedFns = null, findings = null) {
  const tokens = Array.isArray(sourceOrTokens) ? sourceOrTokens : tokenizePhp(String(sourceOrTokens || ''));
  const { fns, topLevel } = scanFunctionsAndTopLevel(tokens, namedFns);
  const out = Array.isArray(findings) ? findings : [];
  analyzeOpenMutatingRestRoutes(tokens, fns, out);
  analyzeNoprivAjaxStateMutations(tokens, fns, out);
  for (const fn of fns.values()) analyzeFileWritesInSlice(fn.bodyTokens, out);
  if (topLevel.length > 0) analyzeFileWritesInSlice(topLevel, out);
  return out;
}
module.exports = { analyzePhpWpSurfaces };
