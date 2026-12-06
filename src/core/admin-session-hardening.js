'use strict';

/**
 * Per-session admin token verification, fail-closed same-origin mutation
 * checking, and canonical private response headers for admin surfaces.
 */

const crypto = require('crypto');

const DEFAULT_SESSION_TTL_MS = 28800000;
const TOKEN_BYTES = 32;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_METHODS = Object.freeze(new Set(['GET', 'HEAD', 'OPTIONS']));

const ADMIN_PRIVATE_HEADERS = Object.freeze({
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
});

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidEpochMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function hashAdminToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function verdict(ok, status, reason, extra) {
  return extra ? { ok, status, reason, ...extra } : { ok, status, reason };
}

function validateSessionRecordSchema(record) {
  if (typeof record !== 'object' || Array.isArray(record)) return false;
  if (!isNonEmptyString(record.sessionId)) return false;
  if (typeof record.tokenHash !== 'string' || !SHA256_HEX_RE.test(record.tokenHash)) return false;
  if (!isValidEpochMs(record.expiresAt)) return false;
  if (typeof record.revoked !== 'boolean') return false;
  if (record.issuedAt !== undefined) {
    if (!isValidEpochMs(record.issuedAt) || record.issuedAt > record.expiresAt) return false;
  }
  return true;
}

/**
 * Issue a unique 32-byte per-session admin token and its hash-only store record.
 */
function issuePerSessionAdminToken(params) {
  if (!params || typeof params !== 'object') {
    throw new TypeError('issuePerSessionAdminToken requires an options object');
  }
  const { sessionId, adminId, issuedAt, ttlMs = DEFAULT_SESSION_TTL_MS } = params;
  if (!isNonEmptyString(sessionId)) throw new TypeError('sessionId must be a non-empty string');
  if (!isNonEmptyString(adminId)) throw new TypeError('adminId must be a non-empty string');
  const startMs = issuedAt === undefined ? Date.now() : issuedAt;
  if (!isValidEpochMs(startMs)) throw new TypeError('issuedAt must be a finite non-negative epoch millisecond');
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TypeError('ttlMs must be a positive finite number');
  }

  const rawToken = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  const sessionRecord = {
    sessionId: sessionId.trim(),
    adminId: adminId.trim(),
    tokenHash: hashAdminToken(rawToken),
    issuedAt: startMs,
    expiresAt: startMs + ttlMs,
    revoked: false,
  };
  return { rawToken, sessionRecord };
}

/**
 * Verify a presented per-session admin token against its stored hash record.
 * Returns three-state { ok, status: 'PASSED' | 'BLOCKED' | 'NOT CHECKED', reason }.
 */
function verifyPerSessionAdminToken(params) {
  if (!params || typeof params !== 'object') {
    return verdict(false, 'NOT CHECKED', 'malformed_input');
  }
  const hasExplicitNow = Object.prototype.hasOwnProperty.call(params, 'now');
  const currentMs = hasExplicitNow ? params.now : Date.now();
  if (!isValidEpochMs(currentMs)) {
    return verdict(false, 'NOT CHECKED', 'clock_unavailable');
  }

  const { rawToken, sessionRecord } = params;
  if (sessionRecord === null || sessionRecord === undefined) {
    return verdict(false, 'BLOCKED', 'missing_session_record');
  }
  if (!validateSessionRecordSchema(sessionRecord)) {
    return verdict(false, 'NOT CHECKED', 'malformed_session_record');
  }
  if (!isNonEmptyString(rawToken)) {
    return verdict(false, 'BLOCKED', 'missing_token');
  }

  const presentedDigest = crypto.createHash('sha256').update(rawToken, 'utf8').digest();
  const storedDigest = Buffer.from(sessionRecord.tokenHash, 'hex');
  if (presentedDigest.length !== storedDigest.length || !crypto.timingSafeEqual(presentedDigest, storedDigest)) {
    return verdict(false, 'BLOCKED', 'token_mismatch');
  }
  if (sessionRecord.revoked) {
    return verdict(false, 'BLOCKED', 'session_revoked');
  }
  if (currentMs > sessionRecord.expiresAt) {
    return verdict(false, 'BLOCKED', 'session_expired');
  }
  return verdict(true, 'PASSED', 'valid_session_token', {
    sessionId: sessionRecord.sessionId,
    adminId: isNonEmptyString(sessionRecord.adminId) ? sessionRecord.adminId : null,
  });
}

function parseOrigin(raw, allowPath) {
  if (!isNonEmptyString(raw)) return null;
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.origin === 'null' || parsed.username || parsed.password) return null;
  if (!allowPath && (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '')) {
    return null;
  }
  return parsed.origin;
}

function readHeaderValue(headers, targetName) {
  const lower = targetName.toLowerCase();
  if (typeof headers.get === 'function') {
    const direct = headers.get(targetName);
    const val = direct !== null && direct !== undefined ? direct : headers.get(lower);
    return val === null || val === undefined ? { present: false, value: '' } : { present: true, value: String(val) };
  }
  let matched = null;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue;
    const raw = headers[key];
    if (raw === undefined || raw === null) continue;
    if (Array.isArray(raw)) {
      if (raw.length === 0) continue;
      if (raw.length > 1) return { present: true, invalid: true, value: '' };
      if (matched !== null) return { present: true, invalid: true, value: '' };
      matched = String(raw[0]);
    } else {
      if (matched !== null) return { present: true, invalid: true, value: '' };
      matched = String(raw);
    }
  }
  return matched === null ? { present: false, value: '' } : { present: true, value: matched };
}

function checkOriginAndReferer(headers, expectedNormalized) {
  const originHeader = readHeaderValue(headers, 'origin');
  if (originHeader.invalid) return verdict(false, 'BLOCKED', 'invalid_origin_header');
  if (originHeader.present && originHeader.value.trim().length > 0) {
    const trimmed = originHeader.value.trim();
    if (trimmed.toLowerCase() === 'null') return verdict(false, 'BLOCKED', 'null_origin');
    const parsedOrigin = parseOrigin(trimmed, false);
    if (!parsedOrigin) return verdict(false, 'BLOCKED', 'invalid_origin_header');
    if (parsedOrigin !== expectedNormalized) return verdict(false, 'BLOCKED', 'origin_mismatch');
    return verdict(true, 'PASSED', 'origin_matched', { verifiedOrigin: parsedOrigin });
  }

  const refererHeader = readHeaderValue(headers, 'referer');
  if (refererHeader.invalid) return verdict(false, 'BLOCKED', 'invalid_referer_header');
  if (!refererHeader.present || refererHeader.value.trim().length === 0) {
    return verdict(false, 'BLOCKED', 'missing_origin_and_referer');
  }
  const refererOrigin = parseOrigin(refererHeader.value, true);
  if (!refererOrigin) return verdict(false, 'BLOCKED', 'invalid_referer_header');
  if (refererOrigin !== expectedNormalized) return verdict(false, 'BLOCKED', 'referer_origin_mismatch');
  return verdict(true, 'PASSED', 'referer_origin_matched', { verifiedOrigin: refererOrigin });
}

/**
 * Fail-closed same-origin verification for state-changing admin requests.
 */
function verifySameOriginMutation(params) {
  if (!params || typeof params !== 'object') {
    return verdict(false, 'NOT CHECKED', 'malformed_input');
  }
  const { method, headers, expectedOrigin } = params;
  if (!isNonEmptyString(method)) {
    return verdict(false, 'NOT CHECKED', 'missing_method');
  }
  const verb = method.trim().toUpperCase();
  if (SAFE_METHODS.has(verb)) {
    return verdict(true, 'PASSED', 'safe_method');
  }

  const expectedNormalized = parseOrigin(expectedOrigin, false);
  if (!expectedNormalized) {
    return verdict(false, 'NOT CHECKED', 'invalid_expected_origin');
  }
  if (!headers || typeof headers !== 'object') {
    return verdict(false, 'NOT CHECKED', 'invalid_headers');
  }

  const fetchSite = readHeaderValue(headers, 'sec-fetch-site');
  if (fetchSite.invalid) {
    return verdict(false, 'BLOCKED', 'invalid_fetch_metadata');
  }
  if (fetchSite.present && fetchSite.value.trim().toLowerCase() === 'cross-site') {
    return verdict(false, 'BLOCKED', 'cross_site_fetch_metadata');
  }

  return checkOriginAndReferer(headers, expectedNormalized);
}

/**
 * Canonical private, non-cacheable response headers for admin endpoints.
 */
function buildAdminPrivateHeaders() {
  return { ...ADMIN_PRIVATE_HEADERS };
}

module.exports = {
  DEFAULT_SESSION_TTL_MS,
  SAFE_METHODS,
  hashAdminToken,
  issuePerSessionAdminToken,
  verifyPerSessionAdminToken,
  verifySameOriginMutation,
  buildAdminPrivateHeaders,
};
