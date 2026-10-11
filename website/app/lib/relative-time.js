'use strict';

/**
 * Relative time — one definition for the owner console (Doctrine #4;
 * docs/admin-audit/05-synthesis.md §3 `RelativeTime`).
 *
 * Before this file the admin carried nine formatters with nine answers for
 * the same instant: "90s ago" vs "2m ago", rounding vs flooring, "never" vs
 * "—" vs "" for a missing time, "3 min ago" vs "3m ago".
 *
 *   formatRelative(then, now)  "just now" · "12s ago" · "4m ago" · "3h ago"
 *                              · "5d ago" · "2y ago"; future → "in 4m".
 *                              Always floors: a reading is never younger
 *                              than it says. Returns null when `then` is not
 *                              a time — the caller says what is unknown.
 *   toEpochMs(value)           ISO string, epoch ms, epoch seconds or Date
 *                              → epoch ms, or null.
 *   absoluteTime(then)         "2026-10-08 09:38 UTC" for titles / tooltips.
 *
 * Plain CommonJS on purpose (same reason as admin/secrets/logic.js):
 * importable by the Next app AND require()-able by node:test.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const YEAR = 365 * DAY;

/** Below this many epoch units a number is seconds, not milliseconds (year 2286 in s). */
const EPOCH_SECONDS_LIMIT = 1e10;

/**
 * @param {string | number | Date | null | undefined} value
 * @returns {number | null}
 */
function toEpochMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < EPOCH_SECONDS_LIMIT ? value * SECOND : value;
  }
  if (typeof value === 'string') {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/**
 * @param {number} ms  a non-negative span
 * @returns {string}   "12s" · "4m" · "3h" · "5d" · "2y"
 */
function span(ms) {
  if (ms < MINUTE) return `${Math.floor(ms / SECOND)}s`;
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < 2 * DAY) return `${Math.floor(ms / HOUR)}h`;
  if (ms < YEAR) return `${Math.floor(ms / DAY)}d`;
  return `${Math.floor(ms / YEAR)}y`;
}

/**
 * @param {string | number | Date | null | undefined} then
 * @param {number} [now] epoch ms; defaults to Date.now()
 * @returns {string | null}
 */
function formatRelative(then, now) {
  const t = toEpochMs(then);
  if (t === null) return null;
  const ref = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const diff = ref - t;
  // Clock skew between box and browser: up to a minute ahead still reads as now.
  if (diff < 5 * SECOND && diff > -MINUTE) return 'just now';
  if (diff < 0) return `in ${span(-diff)}`;
  return `${span(diff)} ago`;
}

/**
 * @param {string | number | Date | null | undefined} then
 * @returns {string | null}
 */
function absoluteTime(then) {
  const t = toEpochMs(then);
  if (t === null) return null;
  return `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

module.exports = { formatRelative, toEpochMs, absoluteTime };
