'use strict';

/**
 * Canonical fail-closed repository visibility guard and indistinguishable
 * public response contract (GT-F.252 / KI 194).
 */

const assert = require('node:assert/strict');

const DEFAULT_RATE_LIMIT_MAX = 60;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;

const UNSCANNED_BADGE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="170" height="20" role="img" aria-label="GateTest: no scan">'
  + '<rect width="70" height="20" fill="#555"/>'
  + '<rect x="70" width="100" height="20" fill="#6b7280"/>'
  + '<text x="35" y="14" fill="#fff" font-size="11" text-anchor="middle">GateTest</text>'
  + '<text x="120" y="14" fill="#fff" font-size="11" text-anchor="middle">no scan</text>'
  + '</svg>';

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const prop of Object.values(value)) {
    if (prop && typeof prop === 'object' && !Object.isFrozen(prop)) deepFreeze(prop);
  }
  return value;
}

const UNSCANNED_PUBLIC_RESPONSE = deepFreeze({
  status: 404,
  headers: {
    'cache-control': 'public, max-age=60, s-maxage=60',
    'content-type': 'application/json; charset=utf-8',
    'x-score-status': 'no-scan',
  },
  body: JSON.stringify({ score: null, grade: null, message: 'No scans found for this repo' }),
  badge: {
    status: 200,
    headers: {
      'cache-control': 'public, max-age=60, s-maxage=60',
      'content-type': 'image/svg+xml',
      'x-score-status': 'no-scan',
    },
    svg: UNSCANNED_BADGE_SVG,
  },
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseTimestampMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function normalizeVisibility(raw) {
  if (typeof raw === 'string') return raw.trim().toLowerCase() === 'public' ? 'public' : 'private';
  if (!isPlainObject(raw)) return 'private';
  const hasVis = raw.visibility !== undefined && raw.visibility !== null;
  const visStr = typeof raw.visibility === 'string' ? raw.visibility.trim().toLowerCase() : null;
  if (hasVis && visStr !== 'public') return 'private';
  if (raw.private !== undefined && raw.private !== null && raw.private !== false) return 'private';
  if (visStr === 'public' || (!hasVis && raw.private === false)) return 'public';
  return 'private';
}

function isVisibilityRevokedByMark(scan) {
  if (!isPlainObject(scan)) return false;
  if (scan.visibilityMarkedPrivate === true) return true;
  const rawMark = scan.markedAt !== undefined ? scan.markedAt : scan.visibilityMarkAt;
  if (rawMark === undefined || rawMark === null) return false;
  const markMs = parseTimestampMs(rawMark);
  const rawObserved = scan.visibilityObservedAt ?? scan.visibility_observed_at ?? scan.scannedAt ?? scan.scanned_at;
  const observedMs = parseTimestampMs(rawObserved);
  return markMs === null || observedMs === null || markMs >= observedMs;
}

function selectLatestScan(scans) {
  if (!Array.isArray(scans) || scans.length === 0) return null;
  let best = null;
  let bestMs = -Infinity;
  for (const row of scans) {
    if (!isPlainObject(row)) return null;
    const ms = parseTimestampMs(row.scannedAt ?? row.scanned_at ?? row.createdAt ?? row.created_at);
    if (ms === null) return scans.find((s) => isPlainObject(s) && normalizeVisibility(s) !== 'public') || null;
    if (best === null || ms > bestMs || (ms === bestMs && normalizeVisibility(row) !== 'public')) {
      best = row;
      bestMs = ms;
    }
  }
  return best;
}

function repoMatchesScan(scan, requestedRepo) {
  if (typeof requestedRepo !== 'string' || requestedRepo.trim() === '') return true;
  const scanRepo = typeof scan.repo === 'string'
    ? scan.repo
    : (typeof scan.ownerRepo === 'string' ? scan.ownerRepo : null);
  return scanRepo === null || scanRepo.trim().toLowerCase() === requestedRepo.trim().toLowerCase();
}

function evaluatePublicRepoRead({ latestScan, scans, requestedRepo } = {}) {
  const candidate = latestScan !== undefined
    ? latestScan
    : (Array.isArray(scans) ? selectLatestScan(scans) : null);
  if (!isPlainObject(candidate) || !repoMatchesScan(candidate, requestedRepo)) {
    return { allowed: false, visibility: 'unknown', publicResponse: UNSCANNED_PUBLIC_RESPONSE };
  }
  if (normalizeVisibility(candidate) !== 'public' || isVisibilityRevokedByMark(candidate)) {
    return { allowed: false, visibility: 'private', publicResponse: UNSCANNED_PUBLIC_RESPONSE };
  }
  return { allowed: true, visibility: 'public', scan: candidate };
}

function normalizeHeaders(headers) {
  assert.ok(isPlainObject(headers), 'headers must be a plain object');
  const sorted = {};
  for (const key of Object.keys(headers).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
    sorted[key.toLowerCase()] = String(headers[key]);
  }
  return sorted;
}

function payloadBytes(payload) {
  if (Buffer.isBuffer(payload)) return payload;
  if (typeof payload === 'string') return Buffer.from(payload, 'utf8');
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

function unwrapResponse(value) {
  return isPlainObject(value) && isPlainObject(value.publicResponse) ? value.publicResponse : value;
}

function assertIndistinguishablePublicResponse(privateResp, unscannedResp) {
  const priv = unwrapResponse(privateResp);
  const unsc = unwrapResponse(unscannedResp);
  assert.ok(isPlainObject(priv) && isPlainObject(unsc), 'both responses must be plain objects');
  assert.strictEqual(priv.status, unsc.status, 'HTTP status must match identically');
  assert.deepStrictEqual(normalizeHeaders(priv.headers), normalizeHeaders(unsc.headers), 'HTTP headers must match');
  assert.ok(payloadBytes(priv.body).equals(payloadBytes(unsc.body)), 'response body bytes must match identically');
  if (priv.badge !== undefined || unsc.badge !== undefined) {
    assert.ok(isPlainObject(priv.badge) && isPlainObject(unsc.badge), 'badge payload must match on both sides');
    assert.strictEqual(priv.badge.status, unsc.badge.status, 'badge status must match identically');
    assert.deepStrictEqual(normalizeHeaders(priv.badge.headers), normalizeHeaders(unsc.badge.headers), 'badge headers must match');
    assert.ok(
      payloadBytes(priv.badge.svg ?? priv.badge.body).equals(payloadBytes(unsc.badge.svg ?? unsc.badge.body)),
      'badge SVG bytes must match identically'
    );
  }
  return true;
}

function rateLimitNotChecked(nowMs, windowMs, reason) {
  return {
    allowed: false,
    status: 'not_checked',
    remaining: 0,
    resetAtMs: nowMs + windowMs,
    retryAfterSec: Math.max(1, Math.ceil(windowMs / 1000)),
    reason,
  };
}

function readRateLimitEntry(store, key) {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    return { ok: false, reason: 'store_unreadable' };
  }
  let entry;
  try {
    entry = store.get(key);
  } catch (_err) {
    return { ok: false, reason: 'store_unreadable' };
  }
  if (entry === undefined || entry === null) return { ok: true, entry: null };
  const valid = isPlainObject(entry) && typeof entry.then !== 'function'
    && Number.isInteger(entry.count) && entry.count >= 0 && Number.isFinite(entry.resetAtMs);
  return valid ? { ok: true, entry } : { ok: false, reason: 'store_corrupt' };
}

function checkScoreRateLimit({
  key,
  store,
  maxRequests = DEFAULT_RATE_LIMIT_MAX,
  windowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
  now = Date.now(),
} = {}) {
  const safeWindow = Number.isFinite(windowMs) && windowMs > 0 ? Math.floor(windowMs) : DEFAULT_RATE_LIMIT_WINDOW_MS;
  const nowMs = Number.isFinite(now) ? now : Date.now();
  if (!Number.isFinite(now)) return rateLimitNotChecked(nowMs, safeWindow, 'invalid_clock');
  if (!Number.isFinite(maxRequests) || maxRequests <= 0) return rateLimitNotChecked(nowMs, safeWindow, 'invalid_limit');
  if (!Number.isFinite(windowMs) || windowMs <= 0) return rateLimitNotChecked(nowMs, safeWindow, 'invalid_window');
  if (typeof key !== 'string' || key.trim() === '') return rateLimitNotChecked(nowMs, safeWindow, 'invalid_key');
  const read = readRateLimitEntry(store, key);
  if (!read.ok) return rateLimitNotChecked(nowMs, safeWindow, read.reason);
  const cap = Math.floor(maxRequests);
  const active = read.entry && read.entry.resetAtMs > nowMs ? read.entry : { count: 0, resetAtMs: nowMs + safeWindow };
  if (active.count >= cap) {
    return {
      allowed: false,
      status: 'blocked',
      remaining: 0,
      resetAtMs: active.resetAtMs,
      retryAfterSec: Math.max(1, Math.ceil((active.resetAtMs - nowMs) / 1000)),
    };
  }
  const next = { count: active.count + 1, resetAtMs: active.resetAtMs };
  try {
    store.set(key, next);
  } catch (_err) {
    return rateLimitNotChecked(nowMs, safeWindow, 'store_unwritable');
  }
  return { allowed: true, status: 'passed', remaining: Math.max(0, cap - next.count), resetAtMs: next.resetAtMs, retryAfterSec: 0 };
}

module.exports = {
  DEFAULT_RATE_LIMIT_MAX,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  UNSCANNED_PUBLIC_RESPONSE,
  normalizeVisibility,
  selectLatestScan,
  evaluatePublicRepoRead,
  assertIndistinguishablePublicResponse,
  checkScoreRateLimit,
};
