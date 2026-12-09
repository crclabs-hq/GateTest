'use strict';

/**
 * Canonical secret & credential redactor (ADR-030 / GT-S.17).
 * Literal regular expressions only (zero dynamic RegExp construction).
 */
/** Return true if a matched Authorization / Bearer / Basic token has credential shape. */
function isAuthTokenShape(prefix, token) {
  if (typeof prefix !== 'string' || typeof token !== 'string' || !token) return false;
  if (/^authorization/i.test(prefix)) return true;
  if (/^[A-Z]+(?:_[A-Z]+)+$/.test(token)) return false;
  if (/^[A-Za-z][A-Za-z0-9_]*=$/.test(token) && (token.length % 4 !== 0 || token.includes('_') || /^[a-z]+=$|^[A-Z]+=$/.test(token))) return false;
  if (/^basic\b/i.test(prefix)) return token.length >= 16 && !/^[A-Za-z_-]+$/.test(token);
  return token.length >= 24 || !/^[A-Za-z_-]+$/.test(token);
}

const REDACT_RULES = Object.freeze([
  // PEM private key blocks (full block first, then standalone header/footer fallback)
  { kind: 'pem_private_key', re: /-{5}BEGIN (?:[A-Z0-9 -]{1,40} )?PRIVATE KEY-{5}(?:(?!-{5}BEGIN )[\s\S]){0,16384}?-{5}END (?:[A-Z0-9 -]{1,40} )?PRIVATE KEY-{5}/g, replace: '[REDACTED:pem_private_key]' },
  { kind: 'pem_private_key', re: /-{5}(?:BEGIN|END) (?:[A-Z0-9 -]{1,40} )?PRIVATE KEY-{5}/g, replace: '[REDACTED:pem_private_key]' },
  // Anthropic keys (must precede generic OpenAI sk- rule)
  { kind: 'anthropic_key', re: /\bsk-ant-(?:api\d{2}-|admin\d{2}-)?[A-Za-z0-9_-]{20,}\b/g, replace: '[REDACTED:anthropic_key]' },
  // Stripe live / restricted keys and webhook signing secrets
  { kind: 'stripe_key', re: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/g, replace: '[REDACTED:stripe_key]' },
  { kind: 'webhook_secret', re: /\bwhsec_[0-9A-Za-z]{8,}\b/g, replace: '[REDACTED:webhook_secret]' },
  // OpenAI keys
  { kind: 'openai_key', re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g, replace: '[REDACTED:openai_key]' },
  // AWS access key IDs and keyed secret access keys
  { kind: 'aws_access_key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: '[REDACTED:aws_access_key]' },
  { kind: 'aws_secret_key', re: /(\bAWS_SECRET_ACCESS_KEY\s*[:=]\s*["']?)[A-Za-z0-9/+=]{32,64}(["']?)/g, replace: '$1[REDACTED:aws_secret_key]$2' },
  // GitHub, GitLab, Slack, npm, GateTest MCP, Google, HuggingFace tokens
  { kind: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/g, replace: '[REDACTED:github_token]' },
  { kind: 'gitlab_token', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g, replace: '[REDACTED:gitlab_token]' },
  { kind: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replace: '[REDACTED:slack_token]' },
  { kind: 'npm_token', re: /\bnpm_[A-Za-z0-9]{20,}\b/g, replace: '[REDACTED:npm_token]' },
  { kind: 'gatetest_mcp_token', re: /\bgtmcp_[A-Za-z0-9]{8,}\b/g, replace: '[REDACTED:gatetest_mcp_token]' },
  { kind: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g, replace: '[REDACTED:google_api_key]' },
  { kind: 'huggingface_token', re: /\bhf_[A-Za-z0-9]{20,}\b/g, replace: '[REDACTED:huggingface_token]' },
  // Authorization Bearer / Basic headers and standalone bearer/basic tokens
  {
    kind: 'auth_header',
    re: /(\bAuthorization["']?[ \t]*[:=][ \t]*["']?(?:Bearer|Basic)[ \t]+)(?!\[REDACTED:[A-Za-z_]+(?::[0-9a-f]+)?\](?:$|[\s"'`,;)}\]]))((?:\[REDACTED:[A-Za-z_]+(?::[0-9a-f]+)?\])?[^\s"'`,;)}\]]+)/gi,
    replace: '$1[REDACTED:auth_header]',
    guard: isAuthTokenShape,
  },
  {
    kind: 'auth_header',
    re: /(\b(?:Bearer|Basic)[ \t]+)([A-Za-z0-9_~+/-][A-Za-z0-9._~+/=-]{6,}[A-Za-z0-9_~+/=-])(?!\.?[A-Za-z0-9_~+/=-])/gi,
    replace: '$1[REDACTED:auth_header]',
    guard: isAuthTokenShape,
  },
  // Standalone three-segment JWTs
  { kind: 'jwt', re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{3,}(?![A-Za-z0-9_-])/g, replace: '[REDACTED:jwt]' },
  // URLs with embedded user:pass credentials (scheme://user:pass@host)
  { kind: 'url_credentials', re: /(\b[a-z][a-z0-9+.-]{1,15}:\/\/)(?!\[REDACTED:[A-Za-z_]+(?::[0-9a-f]+)?\]@)([^/\s:@"'`<>]+):([^/\s@"'`<>]+)@/gi, replace: '$1[REDACTED:url_credentials]@' },
]);

/**
 * Log-line-only supplement rules applied by `redactForLog` on top of canonical
 * `REDACT_RULES` (KI 224 / GT-S.17). Kept separate from `REDACT_RULES` so
 * source-code redaction (`redactText`) never mangles ordinary code identifiers
 * while server logs also scrub Cookie headers, query/JSON secret assignments,
 * short Bearer/Basic tokens, spaced URL passwords, and truncated PEM payloads.
 */
const LOG_TRUNCATED_PEM_RE = /-{5}BEGIN (?:[A-Z0-9 -]{1,40} )?PRIVATE KEY-{5}[\s\S]*?(?:-{5}END (?:[A-Z0-9 -]{1,40} )?PRIVATE KEY-{5}|$)/g;
const LOG_ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const LOG_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const LOG_REDACT_RULES = Object.freeze([
  { kind: 'cookie_header', re: /\b(Set-Cookie|Cookie)\s*:\s*[^\r\n]*/gi, replace: '$1: [REDACTED:cookie_header]' },
  { kind: 'url_credentials', re: /(\b[a-z][a-z0-9+.-]{1,15}:\/\/)[^\s/@:]+:[^/@\r\n]*@/gi, replace: '$1[REDACTED:url_credentials]@' },
  { kind: 'auth_header', re: /\bBearer\s+(?!\[REDACTED:[a-z_]+\](?:[\s,;"']|$))[^\s,;"']+/gi, replace: 'Bearer [REDACTED:auth_header]' },
  { kind: 'auth_header', re: /\bBasic\s+(?!\[REDACTED:[a-z_]+\](?:[^A-Za-z0-9+/=_-]|$))(?:\[REDACTED:[a-z_]+\][A-Za-z0-9+/=_-]+|[A-Za-z0-9+/=_-]{6,})/g, replace: 'Basic [REDACTED:auth_header]' },
  { kind: 'credential_kv', re: /((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key[_-]?base|secret[_-]?key|client[_-]?secret|token|secret|password|passwd|pwd|authorization|signature|session|cookie|key)["']?\s*[:=]\s*["']?)(?!\[REDACTED:[a-z_]+\](?:[\s"'&,;}]|$)|(?:Bearer|Basic)\s+\[REDACTED:[a-z_]+\](?:[\s"'&,;}]|$))[^\s"'&,;}]{3,}/gi, replace: '$1[REDACTED:credential]' },
  { kind: 'stripe_key', re: /\b(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{8,}\b/g, replace: '[REDACTED:stripe_key]' },
]);

/** Redact every recognized credential or secret shape in `text`, returning `{ text, count }`. */
function redactTextWithCount(text) {
  if (typeof text !== 'string') return text == null ? { text: '', count: 0 } : redactTextWithCount(String(text));
  if (!text) return { text: '', count: 0 };
  let out = text;
  let count = 0;
  for (const rule of REDACT_RULES) {
    rule.re.lastIndex = 0;
    if (typeof rule.guard === 'function') {
      out = out.replace(rule.re, (full, pfx, tok) => {
        if (!rule.guard(pfx, tok)) return full;
        count += 1;
        return `${pfx}[REDACTED:${rule.kind}]`;
      });
    } else {
      const matches = out.match(rule.re);
      if (matches && matches.length > 0) {
        count += matches.length;
        rule.re.lastIndex = 0;
        out = out.replace(rule.re, rule.replace);
      }
    }
    rule.re.lastIndex = 0;
  }
  return { text: out, count };
}

/** Redact every recognized credential or secret shape in `text`. */
function redactText(text) {
  return redactTextWithCount(text).text;
}

/** Return true if `text` contains any recognized secret or credential shape. */
function containsSecretShape(text) {
  if (typeof text !== 'string' || !text) return false;
  for (const rule of REDACT_RULES) {
    rule.re.lastIndex = 0;
    if (typeof rule.guard === 'function') {
      let m;
      while ((m = rule.re.exec(text)) !== null) {
        if (rule.guard(m[1], m[2])) { rule.re.lastIndex = 0; return true; }
      }
      rule.re.lastIndex = 0;
    } else {
      const matched = rule.re.test(text);
      rule.re.lastIndex = 0;
      if (matched) return true;
    }
  }
  return false;
}

/** Deeply redact strings inside objects, arrays, and Errors without mutating input. */
function redactObject(val, seen = new WeakSet()) {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return redactText(val);
  if (typeof val !== 'object') return val;
  if (seen.has(val)) return '[Circular]';
  seen.add(val);
  if (Array.isArray(val)) return val.map((item) => redactObject(item, seen));
  if (val instanceof Error) {
    const out = { name: redactText(val.name || 'Error'), message: redactText(val.message || '') };
    if (typeof val.stack === 'string') out.stack = redactText(val.stack);
    if (val.code !== undefined) out.code = redactObject(val.code, seen);
    if (val.cause !== undefined) out.cause = redactObject(val.cause, seen);
    return out;
  }
  const out = {};
  for (const [k, v] of Object.entries(val)) out[k] = redactObject(v, seen);
  return out;
}

/**
 * Redact secrets, headers, and log-sensitive credentials before writing to
 * server/operator logs, stripping unsafe control characters and capping length
 * (default 500 chars; ADR-030 / GT-S.17 / KI 224).
 * @param {unknown} text
 * @param {number} [maxLen=500]
 * @returns {string}
 */
function redactForLog(text, maxLen = 500) {
  const raw = text instanceof Error
    ? (typeof text.stack === 'string' && text.stack ? text.stack : String(text.message || ''))
    : (text == null ? '' : String(text));
  if (!raw) return '';
  LOG_ANSI_RE.lastIndex = 0;
  LOG_CONTROL_CHARS_RE.lastIndex = 0;
  // Strip ANSI escapes and non-newline control chars first so split/wrapped
  // secrets cannot bypass matching while \r/\n remain intact for line-scoped rules.
  let out = raw.replace(LOG_ANSI_RE, '').replace(LOG_CONTROL_CHARS_RE, '');
  LOG_TRUNCATED_PEM_RE.lastIndex = 0;
  out = out.replace(LOG_TRUNCATED_PEM_RE, '[REDACTED:pem_private_key]');
  out = redactText(out);
  for (const rule of LOG_REDACT_RULES) {
    rule.re.lastIndex = 0;
    out = out.replace(rule.re, rule.replace);
  }
  const limit = typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen >= 0 ? Math.floor(maxLen) : 500;
  return out.slice(0, limit);
}

module.exports = { REDACT_RULES, LOG_REDACT_RULES, isAuthTokenShape, redactText, redactTextWithCount, redactObject, containsSecretShape, redactForLog };
