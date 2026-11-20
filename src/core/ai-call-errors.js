'use strict';
/**
 * The error CLASS of a failed model call, for a "not checked" reason.
 *
 * A key typo, an outage, a timeout and a refusal all end an AI review without a
 * verdict. The report must say the review did not run and why, in a word that
 * is safe to print: never the key, never the response body. The API's error
 * `type` (`authentication_error`, `overloaded_error`, ...) and the transport
 * error code (`ECONNREFUSED`) are such words; a message is not.
 */

/** An Error whose only content is a class word; its message is that word. */
function aiCallError(errorClass, status) {
  const safe = /^[A-Za-z0-9_]{1,40}$/.test(String(errorClass)) ? String(errorClass) : 'api_error';
  const err = new Error(safe);
  err.aiErrorClass = safe;
  if (status) err.status = status;
  return err;
}

/** A printable class for any error thrown around a model call. */
function aiErrorClass(err) {
  if (!err) return 'unknown_error';
  if (typeof err.aiErrorClass === 'string') return err.aiErrorClass;
  if (err.message === 'timeout' || err.code === 'ETIMEDOUT') return 'timeout';
  if (typeof err.code === 'string' && /^[A-Z0-9_]+$/.test(err.code)) return err.code;
  if (err instanceof SyntaxError) return 'invalid_response';
  if (err.message === 'No JSON in response') return 'unparseable_response';
  return 'unknown_error';
}

/** The `not checked` reason for a review that could not run. */
function aiNotCheckedReason(what, err) {
  const status = err && err.status ? ` (HTTP ${err.status})` : '';
  return `${what} did not run: the model call failed with ${aiErrorClass(err)}${status}`;
}

module.exports = { aiCallError, aiErrorClass, aiNotCheckedReason };
