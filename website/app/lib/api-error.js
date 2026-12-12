'use strict';

/**
 * Error bodies the customer's browser may print: ONE definition (Doctrine #4). A route answers `{ error, code }`; the raw
 * exception goes to the server log only (publicError). A page prints `customerApiError(body, fallback)`: the sentence for a
 * KNOWN code, else its own fallback, never `body.error`. Pure apart from the log line (its only require is the browser-safe
 * canonical redactor `src/core/redact.js`): the browser imports it.
 */
const { redactForLog } = require('../../../src/core/redact.js');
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
  // A free run that scanned nothing (503 from /api/scan/preview). Same words as scan-error.js `busy`; a test pins the pair.
  not_checked: 'Not checked: nothing was scanned because our scanners are busy, so try again in a minute.',
  free_scan_limited: 'Too many free scans. Wait a few seconds and try again.',
  url_not_public: 'Please paste a valid public website URL, for example https://yoursite.com. Localhost and internal addresses are blocked.',
  private_repo_sign_in: 'That repository is on a git host that needs sign-in to read, so the free scan cannot see it. Scan it through the GateTest integration installed on that repository, or run it locally with: npx -p @gatetest/cli gatetest --suite quick',
  scan_auth_invalid: 'The sign-in details supplied for the page were not valid. Check them and try again.',
  ai_budget_paused: 'AI assistance is paused for today because its daily budget is used up. Please try again tomorrow.',
  payment_required: 'A completed payment is required to run an auto-fix. Complete checkout, then run the fix again.',
  checkout_invalid: 'That checkout session is invalid or incomplete. Check it, or start a new checkout, then try again.',
  payment_not_completed: 'The payment for this fix was not completed. Complete the payment, then try again.',
  payment_not_checked: 'We could not confirm the payment just now, and nothing was run. Try again in a moment; if it keeps failing, contact support.',
  fix_tier_not_allowed: 'This payment tier is scan-only and does not include auto-fix. Upgrade to Scan + Fix or Forensic to run auto-fix.',
  mcp_subscription_inactive: 'This key has no active subscription. Renew it on the MCP page of the GateTest site, then try again.',
  mcp_subscription_unverified: 'The subscription could not be verified right now. You were not charged. Please try again in a minute.',
  fix_input_too_large: 'The request carried too many files (the limit is 500). Send fewer files and try again.',
  fix_model_invalid: 'That model choice is not available. Leave it out to use the default, then try again.',
  byok_key_invalid: 'The API key supplied is not a valid provider key. Check it and try again.',
  ai_unavailable: 'AI fixing is unavailable right now. Supply your own API key to run on it, or try again later.',
  fix_no_fixable: 'There was nothing to fix: only info-level findings remained, and those are not fixed automatically.',
  fix_no_issues: 'There were no fixable issues: each issue needs a file path.',
  repo_target_mismatch: 'That repository is not the one this payment was made for. Use the repository you paid for.',
  pat_invalid_shape: 'The access token supplied is not a recognised GitHub token. Use a classic token, a fine-grained token or an installation token, then try again.',
  pat_rejected: 'The access token supplied was rejected. Check that it is valid and has not expired, then try again.',
  repo_access_denied: 'That repository was not found, or the token supplied cannot reach it. For a private repository the token needs the repository selected (fine-grained) or the full repo scope (classic).',
  repo_probe_failed: 'We could not check access to that repository just now. Please try again in a minute.',
  repo_credential_missing: 'GateTest has no credential that proves access to this repository. Pass customerPat with a token for your own repository (scope repo), or install the GateTest GitHub App on it.',
  repo_host_unsupported: 'Fixes cannot be run on that git host with the credentials available. Install the GateTest integration on the repository, or run the fix locally.',
  repo_access_not_checked: 'We could not check access to that repository just now, and nothing was run. Please try again in a minute.',
  base_branch_unresolved: 'We could not read the repository default branch, so nothing was written. Confirm the repository is reachable and GateTest has read access, then try again.',
  delivery_not_marked: 'Your purchase could not be marked for delivery right now. Nothing was written; try again in a minute.',
  branch_create_failed: 'We could not create the fix branch, so nothing was written. Check that the token has write access to the repository, then try again.',
  fix_budget_exhausted: 'This run used its full AI budget before any fixes were ready to ship. Run the fix again.',
  fix_stored_scan_required: 'A completed scan id is required to run an auto-fix. Run a scan first, then pass its scanId or sessionId.',
  fix_client_fields_refused: 'Client-supplied file contents, runtime events, or finding baselines are not accepted. Pass a stored scanId or sessionId instead.',
  fix_finding_not_in_stored_scan: 'None of the selected findings match the stored scan for this repository, so nothing was run.',
  sign_in_required: 'Sign in to your GateTest account to do this: purchases and credits are recorded against your account.',
  cart_empty: 'The cart is empty. Add at least one item, then check out.',
  cart_too_large: 'The cart holds too many items. Remove some and check out again.',
  cart_item_invalid: 'One of the items cannot be bought this way. Remove it and try again.',
  cart_duplicate: 'An item is in the cart twice. Remove the duplicate and try again.',
  cart_sold_separately: 'A live-site audit is sold separately: buy it from its own page, not in the cart.',
  cart_not_self_serve: 'An item in the cart is not sold through self-serve checkout. Contact sales or join its waitlist from the catalog.',
  cart_mixed_intervals: 'Monthly and yearly items cannot share one subscription. Check out one billing interval at a time.',
  addon_no_subscription: 'Your account has no active pack subscription to add to. Use checkout to start one.',
  addon_foreign_subscription: 'That subscription does not belong to your account.',
  pack_already_owned: 'Your account already has this pack.',
  pack_unavailable: 'This pack is not available to add right now. Please contact support.',
  addon_subscription_inactive: 'Your pack subscription is not active (past due, unpaid or paused). Update your payment method in billing, then add the pack.',
  audit_credit_refund_failed: 'The audit could not be queued and your credit could not be restored automatically. Contact support and we will restore it.',
  addon_failed: 'Adding the pack did not complete. Check your packs before retrying, or contact support.',
  audit_target_invalid: 'Enter a public repository URL to audit, for example https://github.com/owner/repo',
  audit_no_credit: 'Your account has no unspent credit for this audit.',
  audit_queue_busy: 'Too many scans are queued right now. Your credit is kept: try again shortly.',
  audit_already_queued: 'A scan for this credit was already queued, so the credit is spent and no new scan was started. Check your scan history, or use another credit for a new audit.',
  checkout_in_progress: 'A checkout for this pack is already open for your account. Finish it, or try again in about half an hour once it expires.',
  audit_queue_failed: 'The audit could not be queued. Your credit is kept: please try again.',
  fix_stored_scan_not_checked: 'We could not read the stored scan right now, so nothing was run. Try again in a moment.',
});

// `redactForLog` is imported from the single canonical redactor `src/core/redact.js` (GT-S.17 / KI 224).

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

/** Seconds to wait, from a numeric `retryAfter` field only (never free text); else null. */
function retrySeconds(body) {
  const n = body && typeof body === 'object' ? /** @type {{retryAfter?: unknown}} */ (body).retryAfter : undefined;
  return typeof n === 'number' && Number.isFinite(n) && n >= 1 && n <= 3600 ? Math.ceil(n) : null;
}

/** What a hosted API client prints for a failed call: the registry sentence for a KNOWN code, else a status-class sentence that says what to do next (never `error`, `hint` or `reason`, never a bare "HTTP 200"). */
function customerHostedFailure(status, body) {
  const code = body && typeof body === 'object' ? /** @type {{code?: unknown}} */ (body).code : undefined;
  const wait = retrySeconds(body);
  const tail = wait ? ` (try again in about ${wait} seconds)` : '';
  if (isKnownApiErrorCode(code)) return API_ERROR_COPY[/** @type {string} */ (code)] + tail;
  const st = Number.isInteger(status) ? status : 0;
  if (st === 429) return `${API_ERROR_COPY.rate_limited}${tail}`;
  if (st === 401 || st === 403) return 'The request was not authorised. Check the key or token you supplied, then try again or contact support.';
  if (st === 402) return 'Payment or an active subscription is required for this action. Check your subscription, then try again or contact support.';
  if (st >= 400 && st < 500) return `The request could not be completed (HTTP ${st}). Check the input and try again, or contact support.${tail}`;
  if (st >= 500) return `GateTest could not complete this request (HTTP ${st}). Try again later; contact support if it keeps failing.${tail}`;
  if (st >= 200 && st < 300) return 'The service returned an error instead of a result. Try again later; contact support if it keeps failing.';
  return 'The request did not complete. Try again later; contact support if it keeps failing.';
}

module.exports = { customerHostedFailure, API_ERROR_COPY, isKnownApiErrorCode, publicError, customerApiError, redactForLog, describeConnectionError, loggedFailure };
