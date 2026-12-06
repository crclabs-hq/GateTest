'use strict';

/**
 * Canonical secret & credential redactor (ADR-030 / GT-S.17).
 * Literal regular expressions only (zero dynamic RegExp construction).
 */
const REDACT_RULES = Object.freeze([
  // PEM private key blocks (full block first, then truncated header fallback)
  { kind: 'pem_private_key', re: /-{5}BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-{5}[\s\S]*?-{5}END (?:[A-Z0-9 ]+ )?PRIVATE KEY-{5}/g, replace: '[REDACTED:pem_private_key]' },
  { kind: 'pem_private_key', re: /-{5}BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-{5}/g, replace: '[REDACTED:pem_private_key]' },
  // Anthropic keys (must precede generic OpenAI sk- rule)
  { kind: 'anthropic_key', re: /\bsk-ant-(?:api\d{2}-|admin\d{2}-)?[A-Za-z0-9_-]{20,}\b/g, replace: '[REDACTED:anthropic_key]' },
  // Stripe live / restricted keys
  { kind: 'stripe_key', re: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/g, replace: '[REDACTED:stripe_key]' },
  // OpenAI keys
  { kind: 'openai_key', re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g, replace: '[REDACTED:openai_key]' },
  // AWS access key IDs and keyed secret access keys
  { kind: 'aws_access_key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: '[REDACTED:aws_access_key]' },
  { kind: 'aws_secret_key', re: /(\bAWS_SECRET_ACCESS_KEY\s*[:=]\s*["']?)[A-Za-z0-9/+=]{32,64}(["']?)/g, replace: '$1[REDACTED:aws_secret_key]$2' },
  // GitHub, GitLab, Slack, npm, Google tokens
  { kind: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/g, replace: '[REDACTED:github_token]' },
  { kind: 'gitlab_token', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g, replace: '[REDACTED:gitlab_token]' },
  { kind: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replace: '[REDACTED:slack_token]' },
  { kind: 'npm_token', re: /\bnpm_[A-Za-z0-9]{20,}\b/g, replace: '[REDACTED:npm_token]' },
  { kind: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g, replace: '[REDACTED:google_api_key]' },
  // Authorization Bearer / Basic headers and standalone bearer/basic tokens
  { kind: 'auth_header', re: /(\bAuthorization\s*[:=]\s*["']?(?:Bearer|Basic)\s+)[^\s"',;)}\]]+/gi, replace: '$1[REDACTED:auth_header]' },
  { kind: 'auth_header', re: /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{20,}\b/g, replace: '$1[REDACTED:auth_header]' },
  // URLs with embedded user:pass credentials (scheme://user:pass@host)
  { kind: 'url_credentials', re: /(\b[a-z][a-z0-9+.-]{1,15}:\/\/)([^/\s:@"'`<>]+):([^/\s@"'`<>]+)@/gi, replace: '$1[REDACTED:url_credentials]@' },
]);

/** Redact every recognized credential or secret shape in `text`. */
function redactText(text) {
  if (typeof text !== 'string') return text == null ? '' : redactText(String(text));
  if (!text) return '';
  let out = text;
  for (const rule of REDACT_RULES) {
    rule.re.lastIndex = 0;
    out = out.replace(rule.re, rule.replace);
  }
  return out;
}

/** Return true if `text` contains any recognized secret or credential shape. */
function containsSecretShape(text) {
  if (typeof text !== 'string' || !text) return false;
  for (const rule of REDACT_RULES) {
    rule.re.lastIndex = 0;
    const matched = rule.re.test(text);
    rule.re.lastIndex = 0;
    if (matched) return true;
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

module.exports = { REDACT_RULES, redactText, redactObject, containsSecretShape };
