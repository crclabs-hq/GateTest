'use strict';

/**
 * Error bodies the customer's browser may print: ONE definition (Doctrine #4).
 *
 * A route answers `{ error, code }` where `error` is the authored sentence for `code` below and the raw
 * exception goes to the server log only (publicError). A page prints `customerApiError(body, fallback)`:
 * the sentence for a KNOWN code, else the page's own fallback, never `body.error` itself. Before this, a
 * socket error, a library message or the payment provider's own text could reach the page.
 *
 * Pure apart from the log line, no requires: the browser bundle imports it.
 */
const API_ERROR_COPY = Object.freeze({
  server_error: 'Something went wrong on our side. Please try again in a minute.',
  database_unavailable: 'This is temporarily unavailable. Please try again shortly.',
  scan_failed: "We couldn't complete this scan. Please try again in a minute.",
  fix_failed: 'The fix run could not complete. Please try again.',
  checkout_failed: "We couldn't start checkout. Please try again.",
  repo_unreadable: "We couldn't read that repository. Check the address and that it is public, then try again.",
  invalid_request: 'That request was not valid. Please check it and try again.',
  rate_limited: 'Please wait a few seconds and try again.',
  url_required: 'Please enter a website URL.',
  url_invalid: 'Please enter a website URL like https://example.com',
  url_unresolvable: 'That URL cannot be scanned: it does not resolve to a public internet address.',
  repo_url_invalid: 'Please enter a public repository URL, for example https://github.com/owner/repo',
  preview_timeout: 'The preview ran out of time reading the repository. Please try again.',
  preview_failed: 'The preview scan could not complete. Please try again.',
  sales_paused: 'Paid scans are paused. The free scan, App and CLI keep working.',
});

/**
 * A small local redactor for the one log line below (no shared redactor exists on this branch; GT-S.17 is
 * planned). It masks URL credentials, bearer tokens, `key=`/`token=`/`password=` style values (query string,
 * JSON or header form) and the secrets module's known token prefixes, and caps the length.
 * @param {string} text @returns {string}
 */
function redactForLog(text) {
  return String(text)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted private key]')
    .replace(/\b(Set-Cookie|Cookie)\s*:\s*[^\r\n]*/gi, '$1: [redacted]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^/@\r\n]*@/gi, '$1[redacted]@')
    .replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [redacted]')
    .replace(/\bBasic\s+[A-Za-z0-9+/=_-]{6,}/g, 'Basic [redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key[_-]?base|secret[_-]?key|client[_-]?secret|token|secret|password|passwd|pwd|authorization|signature|session|cookie|key)["']?\s*[:=]\s*["']?)[^\s"'&,;}]{3,}/gi, '$1[redacted]')
    .replace(/\bgtmcp_[A-Za-z0-9]{8,}|\bnpm_[A-Za-z0-9]{16,}/g, '[redacted]')
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}|\bsk-[A-Za-z0-9]{20,}|\bwhsec_[A-Za-z0-9]{8,}|\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|\bgh[pousr]_[A-Za-z0-9]{16,}|\bgithub_pat_[A-Za-z0-9_]{16,}|\bxox[abprs]-[A-Za-z0-9-]{8,}|\bAKIA[0-9A-Z]{12,}|\beyJ[\w-]{10,}\.[\w-]{6,}\.[\w-]{3,}|\bglpat-[\w-]{12,}/g, '[redacted]')
    .slice(0, 500);
}

/**
 * The class of a network failure, in words a visitor can act on; never the library's own text (it names IPs and
 * hosts). Used where a public probe reports why it could not connect.
 * @param {unknown} err @returns {string}
 */
function describeConnectionError(err) {
  const code = err && typeof err === 'object' ? String(/** @type {{code?: unknown}} */ (err).code || '') : '';
  if (/^(ECONNREFUSED|ECONNRESET|EPIPE)$/.test(code)) return 'the host refused the connection';
  if (/^(ENOTFOUND|EAI_AGAIN|EAI_NODATA|EAI_NONAME)$/.test(code)) return 'the name did not resolve';
  if (/^(ETIMEDOUT|ESOCKETTIMEDOUT|ECONNABORTED|UND_ERR_CONNECT_TIMEOUT)$/.test(code) || /timed? ?out/i.test(String(err && /** @type {{message?: unknown}} */ (err).message))) return 'timed out';
  if (/^(ERR_SSL|ERR_TLS|CERT_|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED|HOSTNAME_MISMATCH|ERR_TLS_CERT)/.test(code) || /ssl|tls|certificate|handshake/i.test(String(err && /** @type {{message?: unknown}} */ (err).message))) return 'TLS handshake failed';
  return 'the connection failed';
}

/**
 * Log a raw failure (redacted) and return the authored sentence the caller puts in its result.
 * @param {string} where @param {unknown} err @param {string} authored @returns {string}
 */
function loggedFailure(where, err, authored) {
  // eslint-disable-next-line no-console
  console.error(`[${where}]`, redactForLog(err instanceof Error ? err.message : String(err)));
  return authored;
}

/** @param {unknown} code @returns {boolean} */
function isKnownApiErrorCode(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(API_ERROR_COPY, code);
}

/**
 * The body for a failure: authored sentence + code. The raw error is logged here, never returned.
 * @param {unknown} err @param {string} code @param {string} [where]
 */
function publicError(err, code, where) {
  console.error(`[api-error] ${code}${where ? ` ${where}` : ''}:`, redactForLog(err instanceof Error ? err.message : String(err)));
  return { error: API_ERROR_COPY[isKnownApiErrorCode(code) ? code : 'server_error'], code: isKnownApiErrorCode(code) ? code : 'server_error' };
}

/**
 * What a page prints for an error body. A known code gives its authored sentence; anything else gives
 * `fallback` (the page's own sentence). `body.error` is never printed.
 * @param {unknown} body @param {string} fallback
 */
function customerApiError(body, fallback) {
  const code = body && typeof body === 'object' ? /** @type {{code?: unknown}} */ (body).code : undefined;
  return isKnownApiErrorCode(code) ? API_ERROR_COPY[/** @type {string} */ (code)] : fallback;
}

module.exports = { API_ERROR_COPY, isKnownApiErrorCode, publicError, customerApiError, redactForLog, describeConnectionError, loggedFailure };
