'use strict';

/**
 * Signed Offline Entitlement Tokens (GT-F.126 / Research A8).
 * Zero-egress Ed25519 signing and verification with explicit expiry,
 * bounded grace period, clock-skew guard, and three-state honesty.
 */

const crypto = require('crypto');

const TOKEN_PREFIX = 'gtent1';
const TOKEN_VERSION = 1;
const MAX_GRACE_PERIOD_SEC = 30 * 24 * 60 * 60;
const CLOCK_SKEW_MS = 60000;
const MAX_TOKEN_BYTES = 16 * 1024;
const MAX_FEATURES = 256;
const ED25519_SIG_BYTES = 64;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isCleanString(value, maxLen) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLen
    && value.trim() === value && !CONTROL_CHAR_RE.test(value);
}

function parseTimestampMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) && value.getTime() >= 0 ? value.getTime() : null;
  if (typeof value === 'string' && value.length > 0 && value.length <= 64) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  }
  return null;
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new TypeError('Canonical JSON does not allow non-finite numbers');
  }
  return JSON.stringify(value === undefined ? null : value);
}

function decodeStrictBase64Url(segment) {
  if (typeof segment !== 'string' || segment.length === 0 || !BASE64URL_RE.test(segment)) return null;
  const buf = Buffer.from(segment, 'base64url');
  return buf.toString('base64url') === segment ? buf : null;
}

function toEd25519Key(keyPemOrObj, expectedType) {
  if (!keyPemOrObj) throw new TypeError(`Missing Ed25519 ${expectedType} key`);
  const keyObj = (typeof keyPemOrObj === 'object' && keyPemOrObj.type === expectedType)
    ? keyPemOrObj
    : (expectedType === 'private' ? crypto.createPrivateKey(keyPemOrObj) : crypto.createPublicKey(keyPemOrObj));
  if (keyObj.type !== expectedType || keyObj.asymmetricKeyType !== 'ed25519') {
    throw new TypeError(`Expected Ed25519 ${expectedType} key`);
  }
  return keyObj;
}

function validateClaims(claims, { allowDefaultGrace = false } = {}) {
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
    return { ok: false, error: 'claims must be a plain object' };
  }
  if (claims.version !== TOKEN_VERSION) {
    return { ok: false, error: `version must be ${TOKEN_VERSION}` };
  }
  if (!isCleanString(claims.orgId, 128)) return { ok: false, error: 'orgId must be a clean non-empty string' };
  if (!isCleanString(claims.tier, 64)) return { ok: false, error: 'tier must be a clean non-empty string' };
  if (!isCleanString(claims.keyId, 128) || FORBIDDEN_KEYS.has(claims.keyId)) {
    return { ok: false, error: 'keyId must be a valid non-empty string' };
  }
  if (!Array.isArray(claims.features) || claims.features.length > MAX_FEATURES) {
    return { ok: false, error: 'features must be an array of strings' };
  }
  for (const feat of claims.features) {
    if (!isCleanString(feat, 128)) return { ok: false, error: 'every feature must be a clean non-empty string' };
  }
  const issuedAt = parseTimestampMs(claims.issuedAt);
  const expiresAt = parseTimestampMs(claims.expiresAt);
  if (issuedAt === null || expiresAt === null || expiresAt <= issuedAt) {
    return { ok: false, error: 'expiresAt must be a valid timestamp strictly greater than issuedAt' };
  }
  const graceRaw = claims.gracePeriodSec === undefined && allowDefaultGrace ? 0 : claims.gracePeriodSec;
  if (!Number.isInteger(graceRaw) || graceRaw < 0 || graceRaw > MAX_GRACE_PERIOD_SEC) {
    return { ok: false, error: `gracePeriodSec must be an integer between 0 and ${MAX_GRACE_PERIOD_SEC}` };
  }
  return {
    ok: true,
    claims: {
      version: TOKEN_VERSION,
      orgId: claims.orgId,
      tier: claims.tier,
      features: [...claims.features],
      issuedAt,
      expiresAt,
      gracePeriodSec: graceRaw,
      keyId: claims.keyId,
    },
  };
}

function signOfflineEntitlementToken(claims, privateKeyPem) {
  const checked = validateClaims(claims, { allowDefaultGrace: true });
  if (!checked.ok) {
    throw new Error(`Invalid offline entitlement claims: ${checked.error}`);
  }
  const keyObj = toEd25519Key(privateKeyPem, 'private');
  const payloadB64 = Buffer.from(canonicalJson(checked.claims), 'utf8').toString('base64url');
  const signingInput = Buffer.from(`${TOKEN_PREFIX}.${payloadB64}`, 'utf8');
  const sigB64 = crypto.sign(null, signingInput, keyObj).toString('base64url');
  return `${TOKEN_PREFIX}.${payloadB64}.${sigB64}`;
}

function buildResult(status, reason, extra = {}) {
  return { status, valid: status === 'PASSED', reason, inGrace: false, graceRemainingSec: 0, warning: null, claims: null, ...extra };
}

function hasAnyPublicKeys(publicKeysById) {
  if (!publicKeysById || typeof publicKeysById !== 'object') return false;
  if (publicKeysById instanceof Map) return publicKeysById.size > 0;
  return Object.keys(publicKeysById).length > 0;
}

function lookupPublicKey(publicKeysById, keyId) {
  if (!isCleanString(keyId, 128) || FORBIDDEN_KEYS.has(keyId)) return null;
  if (publicKeysById instanceof Map) {
    return publicKeysById.has(keyId) ? publicKeysById.get(keyId) : null;
  }
  return Object.prototype.hasOwnProperty.call(publicKeysById, keyId) ? publicKeysById[keyId] : null;
}

function evaluateTimeBounds(claims, nowMs, allowGrace) {
  if (nowMs < claims.issuedAt - CLOCK_SKEW_MS) return buildResult('BLOCKED', 'token_not_yet_valid');
  if (nowMs <= claims.expiresAt) return buildResult('PASSED', 'active', { claims });
  const graceEndMs = claims.expiresAt + (claims.gracePeriodSec * 1000);
  if (nowMs <= graceEndMs) {
    if (!allowGrace) return buildResult('BLOCKED', 'grace_period_disallowed');
    const graceRemainingSec = Math.max(0, Math.ceil((graceEndMs - nowMs) / 1000));
    return buildResult('PASSED', 'offline_token_in_grace_period', {
      inGrace: true, graceRemainingSec, warning: 'offline_token_in_grace_period', claims,
    });
  }
  return buildResult('BLOCKED', 'token_expired');
}

function parseTokenEnvelope(token) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_BYTES) {
    return { ok: false, reason: 'malformed_token' };
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) {
    return { ok: false, reason: 'malformed_token' };
  }
  const payloadBuf = decodeStrictBase64Url(parts[1]);
  const sigBuf = decodeStrictBase64Url(parts[2]);
  if (!payloadBuf || !sigBuf || sigBuf.length !== ED25519_SIG_BYTES) {
    return { ok: false, reason: 'malformed_token' };
  }
  let rawClaims;
  try {
    rawClaims = JSON.parse(payloadBuf.toString('utf8'));
  } catch (err) {
    return { ok: false, reason: err ? 'invalid_payload_json' : 'invalid_payload_json' };
  }
  if (!rawClaims || typeof rawClaims !== 'object' || Array.isArray(rawClaims)) {
    return { ok: false, reason: 'invalid_claims' };
  }
  return { ok: true, payloadB64: parts[1], payloadText: payloadBuf.toString('utf8'), sigBuf, rawClaims };
}

function verifyOfflineEntitlementToken(token, options = {}) {
  const { publicKeysById, now, allowGrace = true } = options || {};
  if (token === undefined || token === null || (typeof token === 'string' && token.trim() === '')) {
    return buildResult('NOT CHECKED', 'missing_token');
  }
  if (!hasAnyPublicKeys(publicKeysById)) {
    return buildResult('NOT CHECKED', 'missing_public_keys');
  }
  const nowMs = now === undefined ? Date.now() : parseTimestampMs(now);
  if (nowMs === null) {
    return buildResult('NOT CHECKED', 'invalid_clock_time');
  }
  const env = parseTokenEnvelope(token);
  if (!env.ok) return buildResult('BLOCKED', env.reason);
  const rawPubKey = lookupPublicKey(publicKeysById, env.rawClaims.keyId);
  if (!rawPubKey) return buildResult('BLOCKED', 'unknown_key_id');
  let pubKeyObj;
  try {
    pubKeyObj = toEd25519Key(rawPubKey, 'public');
  } catch (err) {
    return buildResult('BLOCKED', err ? 'invalid_public_key' : 'invalid_public_key');
  }
  const signingInput = Buffer.from(`${TOKEN_PREFIX}.${env.payloadB64}`, 'utf8');
  if (!crypto.verify(null, signingInput, pubKeyObj, env.sigBuf)) {
    return buildResult('BLOCKED', 'invalid_signature');
  }
  const checked = validateClaims(env.rawClaims, { allowDefaultGrace: false });
  if (!checked.ok || canonicalJson(checked.claims) !== env.payloadText) {
    return buildResult('BLOCKED', 'invalid_claims');
  }
  return evaluateTimeBounds(checked.claims, nowMs, Boolean(allowGrace));
}

function hasOfflineFeature(verificationResult, featureName) {
  if (!verificationResult || typeof verificationResult !== 'object') return false;
  if (verificationResult.status !== 'PASSED') return false;
  if (!verificationResult.claims || !Array.isArray(verificationResult.claims.features)) return false;
  if (typeof featureName !== 'string' || featureName.length === 0) return false;
  return verificationResult.claims.features.includes(featureName);
}

module.exports = {
  TOKEN_PREFIX, TOKEN_VERSION, MAX_GRACE_PERIOD_SEC, CLOCK_SKEW_MS,
  canonicalJson, signOfflineEntitlementToken, verifyOfflineEntitlementToken, hasOfflineFeature,
};
