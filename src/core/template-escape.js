'use strict';

/**
 * Fail-closed template serialization and CSS color validation helpers
 * for first-party HTML/email/console generators (GT-F.147).
 */

const DEFAULT_FALLBACK_COLOR = '#64748b';
const JS_ESCAPE_RE = /[<>&\u2028\u2029]/g;
const JS_ESCAPE_MAP = Object.freeze({
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
});

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const CSS_VAR_RE = /^var\(--[a-zA-Z0-9_-]{1,64}\)$/;
const CSS_FUNC_RE = /^(?:rgba?|hsla?)\(([0-9.,%/ ]{5,48})\)$/i;
const CSS_NUM_RE = /^(?:\d{1,3}(?:\.\d{1,4})?|\.\d{1,4})%?$/;
const CSS_KEYWORDS = Object.freeze(new Set(['transparent', 'currentColor', 'inherit']));

function isValidCssColor(value) {
  if (typeof value !== 'string') return false;
  if (value.includes('\0') || value.includes('\r') || value.includes('\n')) return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 72) return false;
  if (HEX_COLOR_RE.test(trimmed) || CSS_VAR_RE.test(trimmed) || CSS_KEYWORDS.has(trimmed)) return true;
  const match = CSS_FUNC_RE.exec(trimmed);
  if (!match) return false;
  const body = match[1].trim();
  if (!body || /^[,/]|[,/]$|,,|\/\//.test(body)) return false;
  const parts = body.split(/[,/ ]+/).filter(Boolean);
  return (parts.length === 3 || parts.length === 4) && parts.every((p) => CSS_NUM_RE.test(p));
}

function serializeJavascript(value) {
  if (value === undefined) return 'null';
  let raw;
  try {
    raw = JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  } catch {
    return 'null';
  }
  if (typeof raw !== 'string') return 'null';
  return raw.replace(JS_ESCAPE_RE, (ch) => JS_ESCAPE_MAP[ch]);
}

function sanitizeColor(value, fallback = DEFAULT_FALLBACK_COLOR) {
  if (isValidCssColor(value)) return value.trim();
  if (isValidCssColor(fallback)) return fallback.trim();
  return DEFAULT_FALLBACK_COLOR;
}

module.exports = {
  DEFAULT_FALLBACK_COLOR,
  serializeJavascript,
  sanitizeColor,
};
