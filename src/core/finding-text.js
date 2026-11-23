'use strict';

/**
 * The ONE home for "text from a scanned file that becomes a finding".
 *
 * A repository file can hold a NUL byte, an ESC, a BEL or a lone UTF-16
 * surrogate on the very line a rule flags. Quoted raw, `JSON.stringify` writes
 * U+0000 as the escape `\u0000`, which PostgreSQL jsonb refuses (SQLSTATE
 * 22P05), and an unpaired surrogate escape is refused the same way. One odd
 * byte in a text file then cost the customer the whole result (the queue row
 * was re-run until dead). This module cleans the text once, where findings are
 * built (finding-registry.js), and offers the matching serializer for the store
 * boundary (website/app/lib/scan-queue-store.js, gluecron-callback.js).
 *
 * Rules (documented, pinned by tests/finding-text-control-chars.test.js):
 *   - U+0000 becomes U+FFFD, a visible mark that something was there.
 *   - Every other C0 control except TAB, LF and CR, and DEL (U+007F), is removed
 *     (an ESC left in a finding is a terminal-injection vector).
 *   - A lone surrogate becomes U+FFFD (String.prototype.toWellFormed, Node 20+).
 *   - Text without any of these comes back as the SAME string, so a normal
 *     finding's text and id are byte-identical to before.
 * Linear time, no regular expression. Non-strings pass through unchanged.
 */

const REPLACEMENT = '�';

function isDroppedControl(code) {
  if (code === 0x09 || code === 0x0a || code === 0x0d) return false;
  return code < 0x20 || code === 0x7f;
}

/**
 * @param {*} value
 * @returns {*} a string safe for jsonb and for a terminal; any non-string as given
 */
function cleanFindingText(value) {
  if (typeof value !== 'string') return value;
  let dirty = false;
  for (let i = 0; i < value.length; i++) {
    if (isDroppedControl(value.charCodeAt(i))) { dirty = true; break; }
  }
  let text = value;
  if (dirty) {
    let out = '';
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code === 0) out += REPLACEMENT;
      else if (!isDroppedControl(code)) out += value[i];
    }
    text = out;
  }
  return typeof text.toWellFormed === 'function' ? text.toWellFormed() : text;
}

function hasDirtyKey(obj) {
  for (const k of Object.keys(obj)) if (cleanFindingText(k) !== k) return true;
  return false;
}

// A plain object whose keys carry a control char is rebuilt with clean keys;
// jsonb refuses a `\u0000` in a key exactly as in a value.
function jsonbReplacer(_key, value) {
  if (typeof value === 'string') return cleanFindingText(value);
  if (value && typeof value === 'object' && !Array.isArray(value)
      && Object.getPrototypeOf(value) === Object.prototype && hasDirtyKey(value)) {
    const copy = {};
    for (const k of Object.keys(value)) copy[cleanFindingText(k)] = value[k];
    return copy;
  }
  return value;
}

/**
 * `JSON.stringify` whose output is guaranteed storable as jsonb: no `\u0000`,
 * no unpaired surrogate escape, in any string value or object key. Identical to
 * JSON.stringify for input that has none.
 * @param {*} value
 * @returns {string|undefined}
 */
function jsonbSafeStringify(value) {
  return JSON.stringify(value, jsonbReplacer);
}

const DATA_ERROR_TEXT = /unsupported unicode escape|\\u0000 cannot be converted|unicode (?:high|low) surrogate|invalid input syntax for type json|invalid byte sequence/i;

/**
 * Is this store error about the DATA (SQLSTATE class 22: it fails identically
 * on every attempt) rather than the connection (retryable)? A driver that does
 * not surface `code` is read from its message.
 * @param {*} err
 * @returns {boolean}
 */
function isDataError(err) {
  if (!err) return false;
  const code = typeof err.code === 'string' ? err.code : '';
  if (/^22[0-9A-Z]{3}$/.test(code)) return true;
  return DATA_ERROR_TEXT.test(String(err.message || ''));
}

module.exports = { cleanFindingText, jsonbSafeStringify, isDataError };
