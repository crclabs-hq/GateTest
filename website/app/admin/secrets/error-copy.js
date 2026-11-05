'use strict';
/**
 * /admin/secrets — plain-language copy for every error code. Pure; no secret value passes through.
 * Split out of logic.js (per-file ceiling); logic.js re-exports it.
 */

/** Plain-language copy for every error code the contract names. */
const ERROR_COPY = {
  invalid_name: 'That name is not allowed. Use UPPER_SNAKE_CASE: capital letters, digits and underscores, starting with a letter.',
  value_empty: 'The value is empty. Type or generate a value before saving.',
  value_too_long: 'The value is too long for the store.',
  value_invalid_chars: 'The value contains characters the env file cannot hold (for example a line break). Remove them and try again.',
  step_up_required: 'This action needs you to confirm it is you: your admin password, an authenticator code, or a recovery code.',
  step_up_failed: 'That code is not right. Codes work once and change every 30 seconds; a recovery code works once too.',
  too_many_failed: 'Too many failed confirmations. Wait a few minutes and try again.',
  rate_limited: 'Too many reveals in a short time (10 per 10 minutes). Wait a few minutes and try again.',
  locked: 'Confirmations are locked for 24 hours after repeated failed attempts. An alert was sent. Contact another administrator.',
  history_unavailable: 'The previous version could not be kept, so nothing was changed.',
  invalid_history_id: 'That saved version does not exist.',
  reserved_name: 'That name is reserved. It is set in the box env file only and cannot be changed here.',
  store_unavailable: 'The secrets store is not available: the master key is not configured on the server. See docs/ops/secrets-panel.md.',
  bad_password: 'That password is not correct.',
  admin_password_not_set: 'No admin password is configured on the server, so there is nothing to confirm against. Set GATETEST_ADMIN_PASSWORD in the box env file (one line only) and restart the service.',
  step_up_not_carried: 'You confirmed it is you, but the server did not accept that confirmation for this sign-in. Reload the page, sign in again and retry.',
  step_up_expired: 'Your confirmation ran out (it lasts 15 minutes). Confirm again and retry.',
  throttled: 'Too many attempts. Wait a minute and try again.',
  unauthorized: 'Not signed in as admin. Sign in at /admin first.',
  not_found: 'That secret no longer exists. The list has been refreshed.',
  network: 'Could not reach the server. Check the connection and try again.',
};

/**
 * @param {string | undefined | null} code
 * @param {number} [status]
 */
function errorCopy(code, status) {
  if (code && Object.prototype.hasOwnProperty.call(ERROR_COPY, code)) return ERROR_COPY[code];
  if (status === 401) return ERROR_COPY.unauthorized;
  if (status === 403) return ERROR_COPY.step_up_required;
  if (status === 404) return ERROR_COPY.not_found;
  if (status === 429) return ERROR_COPY.throttled;
  if (status === 503) return ERROR_COPY.store_unavailable;
  if (status && status >= 500) return `The server could not finish that (HTTP ${status}). Nothing was shown or logged.`;
  return 'Something went wrong. Try again.';
}

module.exports = { ERROR_COPY, errorCopy };
