'use strict';
/**
 * Phase 6 launch hardening — gap 5 from the audit (wired in GT-S.0):
 *
 * Classifies non-200 responses from the Anthropic API into clear, actionable
 * diagnostics distinguishing invalid API key (401), out of credit (402 or
 * 400 credit_balance_too_low), rate limit (429), bad request (400),
 * overloaded (529), and 5xx outage. Raw snippets are redacted via canonical
 * `src/core/redact.js` so upstream error payloads can never leak credentials.
 *
 * Pure function. No side effects. Importable from .js and .ts call sites.
 *
 * @typedef {{ kind: string, status: number, message: string, action: string|null, raw: string }} ClassifiedError
 */

const { redactForLog } = require('../../../src/core/redact.js');

const KIND_KEY_INVALID = 'key-invalid';
const KIND_OUT_OF_CREDIT = 'out-of-credit';
const KIND_RATE_LIMITED = 'rate-limited';
const KIND_BAD_REQUEST = 'bad-request';
const KIND_OVERLOADED = 'overloaded';
const KIND_DOWN = 'api-down';
const KIND_UNKNOWN = 'unknown';

const MAX_INPUT_CHARS = 4096;
const MAX_RAW_CHARS = 200;

/**
 * Redact and bound any upstream error body before classification and `raw`.
 * @param {unknown} body
 * @returns {string}
 */
function sanitizeRawBody(body) {
  if (body == null) return '';
  let text;
  if (typeof body === 'string') {
    text = body;
  } else if (body instanceof Error) {
    text = String(body);
  } else if (typeof body === 'object') {
    try { text = JSON.stringify(body); } catch { text = String(body); } // error-ok — circular object fallback
  } else {
    text = String(body);
  }
  return redactForLog(text.slice(0, MAX_INPUT_CHARS), MAX_INPUT_CHARS);
}

/**
 * @param {number} status — HTTP status from Anthropic
 * @param {unknown} [body] — optional response body for context (redacted, max 200 chars in `raw`)
 * @returns {ClassifiedError}
 */
function classifyAnthropicError(status, body = '') {
  const redacted = sanitizeRawBody(body);
  const snippet = redacted.slice(0, MAX_RAW_CHARS);

  if (status === 401) {
    return {
      kind: KIND_KEY_INVALID,
      status,
      message: 'Anthropic API key is invalid or revoked.',
      action: 'Generate a new key at https://console.anthropic.com/settings/keys and update ANTHROPIC_API_KEY in your environment.',
      raw: snippet,
    };
  }

  // Anthropic returns 402 for billing problems but the official error code
  // is also "credit_balance_too_low" inside a 400 body. Catch both shapes.
  if (status === 402 || /credit[_ ]balance|insufficient[_ ]credit|out[_ ]of[_ ]credit/i.test(redacted)) {
    return {
      kind: KIND_OUT_OF_CREDIT,
      status,
      message: 'Anthropic credit balance exhausted — top up to resume AI features.',
      action: 'Add credit at https://console.anthropic.com/settings/billing.',
      raw: snippet,
    };
  }

  if (status === 429) {
    return {
      kind: KIND_RATE_LIMITED,
      status,
      message: 'Anthropic rate limit hit — too many requests.',
      action: 'Retry after a short delay, or request a higher rate limit at https://console.anthropic.com/settings/limits.',
      raw: snippet,
    };
  }

  if (status === 400) {
    return {
      kind: KIND_BAD_REQUEST,
      status,
      message: 'Anthropic rejected the request as malformed.',
      action: 'Likely a context-window overflow or a prompt-content policy refusal. Inspect the raw body.',
      raw: snippet,
    };
  }

  if (status === 529) {
    return {
      kind: KIND_OVERLOADED,
      status,
      message: 'Anthropic API is overloaded right now.',
      action: 'Retry with exponential backoff. Check https://status.anthropic.com.',
      raw: snippet,
    };
  }

  if (status >= 500 && status < 600) {
    return {
      kind: KIND_DOWN,
      status,
      message: 'Anthropic API is temporarily down or returned a 5xx.',
      action: 'Retry shortly. Check https://status.anthropic.com.',
      raw: snippet,
    };
  }

  return {
    kind: KIND_UNKNOWN,
    status,
    message: `Anthropic returned an unexpected ${status}.`,
    action: null,
    raw: snippet,
  };
}

/**
 * Format the classification for error.message — what bubbles up through
 * the route and into the customer-visible scan response.
 *
 * @param {ClassifiedError} c
 * @returns {string}
 */
function formatAnthropicError(c) {
  if (c.action) return `${c.message} ${c.action}`;
  return c.message;
}

module.exports = {
  KIND_KEY_INVALID,
  KIND_OUT_OF_CREDIT,
  KIND_RATE_LIMITED,
  KIND_BAD_REQUEST,
  KIND_OVERLOADED,
  KIND_DOWN,
  KIND_UNKNOWN,
  classifyAnthropicError,
  formatAnthropicError,
};
