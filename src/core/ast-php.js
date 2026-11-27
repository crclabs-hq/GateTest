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
  splitTopLevelArgs,
  analyzePhpTaintInSlice,
  collectTaintReturningFunctions,
} = require('./ast-php-taint');

const AUTH_GUARDS = new Set(['wp_verify_nonce', 'check_ajax_referer', 'check_admin_referer', 'current_user_can']);
const STATE_MUTATORS = new Set([
  'update_option', 'delete_option', 'add_option', 'update_site_option',
  'wp_insert_post', 'wp_update_post', 'wp_delete_post',
  'wp_insert_user', 'wp_update_user', 'wp_create_user', 'wp_delete_user',
  'update_user_meta', 'update_post_meta', 'file_put_contents', 'unlink',
]);
const WPDB_MUTATORS = new Set(['query', 'insert', 'update', 'delete', 'replace']);
const MUTATING_HTTP_RE = /\b(?:POST|PUT|PATCH|DELETE|CREATABLE|EDITABLE|DELETABLE|ALLMETHODS)\b/i;

function collectNamedFunctions(tokens) {
  const fns = new Map();
  for (let i = 0; i < tokens.length - 3; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i].value.toLowerCase() === 'function' && tokens[i + 1].type === 'ident') {
      const name = tokens[i + 1].value;
      const openParen = i + 2;
      if (!tokens[openParen] || tokens[openParen].value !== '(') continue;
      const closeParen = findMatchingDelim(tokens, openParen, '(', ')');
      let braceIdx = closeParen + 1;
      while (braceIdx < tokens.length && tokens[braceIdx].value !== '{' && tokens[braceIdx].value !== ';') {
        braceIdx += 1;
      }
      if (tokens[braceIdx] && tokens[braceIdx].value === '{') {
        const closeBrace = findMatchingDelim(tokens, braceIdx, '{', '}');
        fns.set(name, {
          name,
          line: tokens[i].line,
          bodyTokens: tokens.slice(braceIdx + 1, closeBrace),
        });
      }
    }
  }
  return fns;
}

function bodyHasAuthGuard(bodyTokens) {
  for (let i = 0; i < bodyTokens.length; i += 1) {
    if (bodyTokens[i].type === 'ident' && AUTH_GUARDS.has(bodyTokens[i].value.toLowerCase())) return true;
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

function analyzeWordPressHooksAndRest(tokens, namedFns, findings) {
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident' || !tokens[i + 1] || tokens[i + 1].value !== '(') continue;
    const fnLower = t.value.toLowerCase();

    // 1. Unauthenticated AJAX mutations: add_action('wp_ajax_nopriv_*', handler)
    if (fnLower === 'add_action') {
      const closeParen = findMatchingDelim(tokens, i + 1, '(', ')');
      const args = splitTopLevelArgs(tokens, i + 2, closeParen);
      const hookArg = args[0] && args[0][0];
      if (!hookArg || hookArg.type !== 'string' || !hookArg.value.startsWith('wp_ajax_nopriv_')) continue;

      const handlerArg = args[1] || [];
      let handlerTokens = null;
      let handlerName = 'anonymous_closure';

      if (handlerArg.length === 1 && handlerArg[0].type === 'string' && namedFns.has(handlerArg[0].value)) {
        handlerName = handlerArg[0].value;
        handlerTokens = namedFns.get(handlerName).bodyTokens;
      } else {
        const braceIdx = handlerArg.findIndex((tok) => tok.value === '{');
        if (braceIdx >= 0) {
          const closeBrace = findMatchingDelim(handlerArg, braceIdx, '{', '}');
          handlerTokens = handlerArg.slice(braceIdx + 1, closeBrace);
        }
      }

      if (handlerTokens && !bodyHasAuthGuard(handlerTokens)) {
        const mutation = findFirstStateMutation(handlerTokens);
        if (mutation) {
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
      const closeParen = findMatchingDelim(tokens, i + 1, '(', ')');
      const args = splitTopLevelArgs(tokens, i + 2, closeParen);
      const configArg = args[2] || [];
      let hasReturnTrue = false;
      let hasMutatingMethod = false;

      for (let k = 0; k < configArg.length - 2; k += 1) {
        if (configArg[k].type === 'string' && configArg[k + 1].value === '=>') {
          const key = configArg[k].value.toLowerCase();
          const valTok = configArg[k + 2];
          if (key === 'permission_callback' && valTok.type === 'string' && valTok.value === '__return_true') {
            hasReturnTrue = true;
          }
          if (key === 'methods') {
            let scanEnd = k + 2;
            while (scanEnd < configArg.length && configArg[scanEnd].value !== ',') scanEnd += 1;
            const joined = configArg.slice(k + 2, scanEnd).map((x) => x.value).join(' ');
            if (MUTATING_HTTP_RE.test(joined)) hasMutatingMethod = true;
          }
        }
      }

      if (hasReturnTrue && hasMutatingMethod) {
        findings.push({
          rule: 'wp-php:rest-open-permission-callback',
          severity: 'error',
          line: t.line,
          message: 'register_rest_route() exposes a mutating HTTP method with permission_callback => "__return_true"',
          suggestion: 'Enforce a capability check such as current_user_can("edit_posts") in permission_callback.',
        });
      }
    }
  }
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
function analyzePhpWordPress(source, filePath = 'plugin.php') {
  const tokens = tokenizePhp(source);
  const namedFns = collectNamedFunctions(tokens);
  const taintReturningFns = collectTaintReturningFunctions(namedFns);
  const findings = [];

  analyzePhpTaintInSlice(tokens, findings, taintReturningFns);
  for (const fn of namedFns.values()) {
    analyzePhpTaintInSlice(fn.bodyTokens, findings, taintReturningFns);
  }
  analyzeWordPressHooksAndRest(tokens, namedFns, findings);

  // Deduplicate by rule + line
  const deduped = [];
  const seen = new Set();
  for (const f of findings) {
    const key = `${f.rule}:${f.line}:${f.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(f);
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
