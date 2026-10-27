/**
 * Feedback ingest — validation and redaction for POST /api/feedback.
 *
 * Two customer loops post here (Craig 2026-09-16, "bad feedback must reach
 * us before it reaches a review site"):
 *   - the one-question prompt under every hosted scan result
 *     ("Was this scan useful?" → up / down + one optional line), and
 *   - the "Wrong?" link on a finding row (rating down, surface "finding",
 *     rule = the finding's module:rule — never code content).
 *
 * Everything the customer types is treated as hostile: the body is shape-
 * checked field by field, and free text is REDACTED before it is stored —
 * a pasted API key or e-mail address must never reach the database or the
 * public GitHub issue the escalation opens. The redaction set is a compact
 * copy of the vendor-shaped patterns in src/modules/secrets.js; that module
 * is a scanner class over a file tree and is not importable from a Next
 * route, so the shapes are restated here and tests/feedback-loop.test.js
 * holds them to the same control pair (a token and an e-mail go, prose
 * stays).
 *
 * Pure CommonJS, no I/O — the route and the tests both load it directly.
 */

'use strict';

const MAX_TEXT_LEN = 1000;
const MAX_RAW_TEXT_LEN = 4000;
const MAX_SURFACE_LEN = 40;
const MAX_TIER_LEN = 40;
const MAX_SCAN_ID_LEN = 100;
const MAX_PAGE_LEN = 300;
const MAX_RULE_LEN = 120;

const RATINGS = new Set(['up', 'down']);
const SURFACE_RE = /^[a-z][a-z0-9-]*$/;
// `module` | `module:rule` — the .gatetestignore grammar src/core/ignore-file.js parses.
const RULE_RE = /^[A-Za-z][\w-]*(:[A-Za-z][\w./-]*)?$/;

// Vendor-shaped credentials — recognisable from the value alone.
const VENDOR_TOKEN_RES = [
  /-----BEGIN[^-]*-----[\s\S]*?-----END[^-]*-----/g,   // PEM blocks
  /\b[sprk]k_(?:live|test)_[A-Za-z0-9]{8,}\b/g,         // Stripe-style keys
  /\bsk-[A-Za-z0-9_-]{16,}/g,                           // sk-… API keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,                    // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,                  // GitHub fine-grained
  /\bAKIA[0-9A-Z]{16}\b/g,                              // AWS access key id
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,                    // Slack tokens
  /\bgtmcp_[A-Za-z0-9]{20,}\b/g,                        // our own hosted-MCP key
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,               // Authorization headers
];
// `password = …`, `token: …` — identifier-keyed, any 6+ char value.
const IDENTIFIER_KEYED_RE =
  /\b(password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|authorization)\b\s*[:=]\s*["']?[^\s"',;]{6,}/gi;
// user:pass@host inside a URL.
const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
// A 40+ character run mixing letters and digits is key material, not prose.
const LONG_OPAQUE_RE = /\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{40,}\b/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

// Payment cards (PCI: a card number is never stored, mailed or logged). A
// candidate is a run of digit groups joined by a single space, dash or
// no-break space; it is a card only when 13-19 of its digits, starting and
// ending on a group boundary, pass the Luhn check. A long number that fails
// Luhn (order id, timestamp, phone) is prose and stays.
const CARD_RUN_RE = /\d+(?:[  -]\d+)*/g;
// Card data written next to a number: a labelled CVV/CVC or expiry.
const CARD_CUE = String.raw`(?:cvv2?|cvc2?|security\s+code|exp(?:iry|iration|ires)?(?:\s+date)?)`;
const CARD_CUE_VALUE = String.raw`${CARD_CUE}\s*(?:is|[:=#])?\s*(?:\d{1,2}\s*[/-]\s*\d{2,4}|\d{3,4})(?!\d)`;
const CARD_SIDE = String.raw`[\s,;:/(-]*(?:and\s+)?${CARD_CUE_VALUE}`;
const CARD_BARE_EXPIRY = String.raw`[\s,;(]*(?:0[1-9]|1[0-2])\s*/\s*(?:\d{4}|\d{2})(?!\d)`;
const CARD_AFTER_RE = new RegExp(String.raw`^(?:${CARD_SIDE}|${CARD_BARE_EXPIRY})+`, 'i');
const CARD_BEFORE_RE = new RegExp(String.raw`(?:\b${CARD_CUE_VALUE}[\s,;:/-]*(?:and\s+)?)+$`, 'i');
// A labelled CVV is authentication data wherever it appears, card number or not.
const CVV_ALONE_RE = /\b(?:cvv2?|cvc2?|security\s+code)\s*(?:is|[:=#])?\s*\d{3,4}(?!\d)/gi;

/** Luhn check over a string of ASCII digits. */
function luhnValid(digits) {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/**
 * Absolute [start, end) spans of the digit-group runs inside one candidate
 * that pass Luhn at 13-19 digits. Every valid window counts and overlapping
 * windows merge: a stray leading group ("order 12345 4242 ...") that happens
 * to make a shorter window valid can never leave part of the real card
 * showing.
 */
function cardSpansIn(run, offset) {
  const groups = [...run.matchAll(/\d+/g)].map((m) => ({ start: offset + m.index, end: offset + m.index + m[0].length, digits: m[0] }));
  const spans = [];
  for (let a = 0; a < groups.length; a++) {
    let digits = '';
    for (let b = a; b < groups.length && digits.length + groups[b].digits.length <= 19; b++) {
      digits += groups[b].digits;
      if (digits.length < 13 || !luhnValid(digits)) continue;
      const last = spans[spans.length - 1];
      if (last && groups[a].start <= last[1]) last[1] = Math.max(last[1], groups[b].end);
      else spans.push([groups[a].start, groups[b].end]);
    }
  }
  return spans;
}

/**
 * Replace every payment-card number (and the CVV / expiry written next to
 * it) with [redacted-card]. The ONE card redactor: redactFeedbackText runs it
 * for the feedback and support-turn path, and the support store, the ticket
 * mail and the Ops reads call it on whatever they persist, send or show. It
 * collapses no whitespace and caps no length — callers keep their layout.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function redactCardData(raw) {
  const s = typeof raw === 'string' ? raw : String(raw == null ? '' : raw);
  const spans = [];
  for (const m of s.matchAll(CARD_RUN_RE)) spans.push(...cardSpansIn(m[0], m.index));
  let out = '';
  let last = 0;
  spans.forEach(([start, end], i) => {
    const before = CARD_BEFORE_RE.exec(s.slice(last, start));
    const after = CARD_AFTER_RE.exec(s.slice(end));
    const limit = i + 1 < spans.length ? spans[i + 1][0] : s.length;
    out += s.slice(last, before ? start - before[0].length : start) + '[redacted-card]';
    last = Math.min(after ? end + after[0].length : end, limit);
  });
  return (out + s.slice(last)).replace(CVV_ALONE_RE, '[redacted-card]');
}

/**
 * Strip anything that looks like a credential or an e-mail address, then
 * cap the result. Returns null for empty / non-string input.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
function redactFeedbackText(raw) {
  if (typeof raw !== 'string') return null;
  // Drop control characters (keep tab / newline for the whitespace collapse
  // below). Unicode property escape, not `\u` ranges — the homoglyph rule
  // reads escaped control characters in a regex literal as the characters.
  let s = raw.slice(0, MAX_RAW_TEXT_LEN).replace(/(?![\t\n\r])\p{Cc}/gu, '');
  for (const re of VENDOR_TOKEN_RES) s = s.replace(re, '[redacted]');
  s = s.replace(URL_USERINFO_RE, '$1[redacted]@');
  s = s.replace(IDENTIFIER_KEYED_RE, '$1=[redacted]');
  s = s.replace(EMAIL_RE, '[redacted-email]');
  s = redactCardData(s);
  s = s.replace(LONG_OPAQUE_RE, '[redacted]');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, MAX_TEXT_LEN);
}

function optionalString(value, max, field, errors) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') { errors.push(`${field} must be a string`); return null; }
  const trimmed = value.trim();
  if (trimmed.length > max) { errors.push(`${field} too long (max ${max} chars)`); return null; }
  return trimmed || null;
}

/**
 * Shape-check a feedback body. Returns the normalised, REDACTED event or
 * the 400 the route should send. `page` is reduced to its path — a query
 * string can carry a Stripe session id and belongs to nobody's feedback row.
 *
 * @param {unknown} body
 * @returns {{ ok: true, event: object } | { ok: false, status: 400, error: string }}
 */
function validateFeedbackBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Invalid request body' };
  }
  const errors = [];
  const surface = typeof body.surface === 'string' ? body.surface.trim().toLowerCase() : '';
  if (!surface) errors.push('missing required field: surface');
  else if (surface.length > MAX_SURFACE_LEN || !SURFACE_RE.test(surface)) errors.push('invalid surface');

  const rating = typeof body.rating === 'string' ? body.rating.trim().toLowerCase() : '';
  if (!rating) errors.push('missing required field: rating');
  else if (!RATINGS.has(rating)) errors.push('invalid rating — expected "up" or "down"');

  const tier = optionalString(body.tier, MAX_TIER_LEN, 'tier', errors);
  const scanId = optionalString(body.scanId, MAX_SCAN_ID_LEN, 'scanId', errors);
  // A rule that does not parse as `module` / `module:rule` is dropped, not
  // rejected — the text still records the complaint; the escalation just
  // cannot key an issue on it.
  const ruleRaw = optionalString(body.rule, MAX_RULE_LEN, 'rule', errors);
  const rule = ruleRaw && RULE_RE.test(ruleRaw) ? ruleRaw : null;
  let page = optionalString(body.page, MAX_PAGE_LEN, 'page', errors);
  if (page) page = page.split(/[?#]/)[0] || null;
  if (body.text !== undefined && body.text !== null && typeof body.text !== 'string') errors.push('text must be a string');

  if (errors.length) return { ok: false, status: 400, error: errors.join('; ') };
  return {
    ok: true,
    event: { surface, rating, tier, scanId, rule, page, text: redactFeedbackText(body.text) },
  };
}

module.exports = {
  redactFeedbackText,
  redactCardData,
  luhnValid,
  validateFeedbackBody,
  MAX_TEXT_LEN,
  RATINGS,
  RULE_RE,
};
