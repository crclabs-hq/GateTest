'use strict';

/**
 * The client of the one licence verifier, POST {apiBaseUrl}/api/v1/license/verify
 * (ADR-011), plus signed Ed25519 offline entitlement tokens (GT-F.126 / research A8).
 * Keys and offline tokens are never logged, never echoed, and never placed in a
 * message in full (`maskKey`).
 *
 * Three states, never a silent pass (Doctrine 1):
 *   { ok: true,  entitlements, ... }       verifier or offline Ed25519 signature accepted
 *   { ok: false, reason: 'key rejected' }  the online verifier explicitly said 401 / 403
 *   { ok: false, reason: 'not checked: <why>' } no answer, offline without valid token,
 *        or expired / untrusted / malformed offline token
 */

const { apiBaseUrl } = require('./site-url');
const { isOffline } = require('./offline');
const { TOKEN_PREFIX, verifyOfflineEntitlementToken } = require('./offline-entitlement-token');

const VERIFY_PATH = '/api/v1/license/verify';
const DEFAULT_TIMEOUT_MS = 5000;
const OFFLINE_TOKEN_ENV_VAR = 'GATETEST_OFFLINE_ENTITLEMENT_TOKEN';
const PUBLIC_KEY_ENV_VAR = 'GATETEST_ENTITLEMENT_PUBLIC_KEY';
const TOKEN_PREFIX_DOT = `${TOKEN_PREFIX}.`;
const MAX_TOKEN_BYTES = 16 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const OFFLINE_REASONS = new Map([
  ['missing_token', 'no offline entitlement token supplied'],
  ['missing_public_keys', 'offline entitlement public key not configured'],
  ['invalid_clock_time', 'offline entitlement clock time is invalid'],
  ['malformed_token', 'offline entitlement token is malformed'],
  ['invalid_payload_json', 'offline entitlement token payload is unreadable'],
  ['invalid_claims', 'offline entitlement token claims are invalid'],
  ['unknown_key_id', 'offline entitlement token key id is not trusted'],
  ['invalid_public_key', 'offline entitlement public key is invalid'],
  ['invalid_signature', 'offline entitlement token signature failed verification'],
  ['token_not_yet_valid', 'offline entitlement token is not yet valid'],
  ['grace_period_disallowed', 'offline entitlement token is expired (grace disallowed)'],
  ['token_expired', 'offline entitlement token is expired'],
]);

/** `gt…` plus the last four characters; a key too short to mask shows `gt…` alone. */
function maskKey(key) {
  const s = typeof key === 'string' ? key.trim() : '';
  return s.length > 8 ? `gt…${s.slice(-4)}` : 'gt…';
}

function notChecked(why) {
  return { ok: false, reason: `not checked: ${why}` };
}

function safeIsoDate(ms) {
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function normalizePem(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return !trimmed.includes('\n') && trimmed.includes('\\n') ? trimmed.replace(/\\n/g, '\n') : trimmed;
}

function peekTokenKeyId(token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_BYTES) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1]) return null;
  try {
    const raw = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const keyId = raw.keyId;
    if (typeof keyId !== 'string' || !keyId || keyId.length > 128 || FORBIDDEN_KEYS.has(keyId)) return null;
    return keyId;
  } catch { // error-ok — malformed payload is rejected cleanly by verifyOfflineEntitlementToken
    return null;
  }
}

function toSingleKeyMap(token, key) {
  const normalized = normalizePem(key);
  if (!normalized) return null;
  return new Map([[peekTokenKeyId(token) || '__single__', normalized]]);
}

/**
 * Canonical parser for GATETEST_ENTITLEMENT_PUBLIC_KEY (Doctrine #4 — shared
 * by offline entitlement tokens and offline DSSE pack licences): accepts a
 * raw PEM, a single-line escaped-`\n` PEM, or a JSON `{ keyId: pem }` rotation map.
 */
function parseEntitlementPublicKeys(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return { ok: true, single: null, keysById: null };
  if (trimmed.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch { // error-ok — invalid JSON public key config fails closed below
      return { ok: false, reason: 'entitlement public key is invalid' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'entitlement public key is invalid' };
    }
    const map = new Map();
    for (const [kid, val] of Object.entries(parsed)) {
      if (!FORBIDDEN_KEYS.has(kid) && typeof val === 'string' && val.trim()) {
        map.set(kid, normalizePem(val));
      }
    }
    return { ok: true, single: null, keysById: map };
  }
  return { ok: true, single: normalizePem(trimmed), keysById: null };
}

function parsePublicKeyString(token, raw) {
  const parsed = parseEntitlementPublicKeys(raw);
  if (!parsed.ok) return { ok: false, reason: 'offline entitlement public key is invalid' };
  if (parsed.keysById) return { ok: true, keys: parsed.keysById };
  if (parsed.single) return { ok: true, keys: toSingleKeyMap(token, parsed.single) };
  return { ok: true, keys: null };
}

function resolvePublicKeys(token, options, env) {
  if (Object.prototype.hasOwnProperty.call(options, 'publicKeysById') || Object.prototype.hasOwnProperty.call(options, 'publicKeys')) {
    const provided = options.publicKeysById !== undefined ? options.publicKeysById : options.publicKeys;
    return { ok: true, keys: provided || null };
  }
  if (Object.prototype.hasOwnProperty.call(options, 'publicKey')) {
    const pk = options.publicKey;
    if (!pk) return { ok: true, keys: null };
    if (typeof pk === 'string') return parsePublicKeyString(token, pk);
    if (typeof pk === 'object' && pk.type === 'public') return { ok: true, keys: toSingleKeyMap(token, pk) };
    return { ok: true, keys: pk };
  }
  const envRaw = env && typeof env[PUBLIC_KEY_ENV_VAR] === 'string' ? env[PUBLIC_KEY_ENV_VAR] : '';
  return parsePublicKeyString(token, envRaw);
}

function verifyOffline(token, options, env) {
  const keyCfg = resolvePublicKeys(token, options, env);
  if (!keyCfg.ok) return notChecked(keyCfg.reason);
  const verdict = verifyOfflineEntitlementToken(token, {
    publicKeysById: keyCfg.keys,
    now: options.now,
    allowGrace: options.allowGrace,
  });
  if (verdict.status === 'PASSED' && verdict.claims) {
    const { claims } = verdict;
    const result = {
      ok: true,
      entitlements: [...claims.features],
      org: claims.orgId,
      tier: claims.tier,
      expiresAt: safeIsoDate(claims.expiresAt),
      source: 'offline_token',
      grace: Boolean(verdict.inGrace),
    };
    if (verdict.inGrace) {
      const graceUntilMs = claims.expiresAt + (claims.gracePeriodSec * 1000);
      result.graceUntil = safeIsoDate(graceUntilMs);
      result.graceRemainingSec = verdict.graceRemainingSec;
      result.warning = `offline entitlement token is in grace period (${verdict.graceRemainingSec}s remaining)`;
    }
    return result;
  }
  return notChecked(OFFLINE_REASONS.get(verdict.reason) || 'offline entitlement token could not be verified');
}

async function verifyOnline(k, options) {
  const doFetch = options.fetch || globalThis.fetch;
  if (typeof doFetch !== 'function') return { ok: false, rejected: false, why: 'this runtime has no fetch' };
  const baseUrl = options.baseUrl || apiBaseUrl();
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await doFetch(`${baseUrl}${VERIFY_PATH}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{}',
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) return { ok: false, rejected: true };
    if (res.status !== 200) return { ok: false, rejected: false, why: `the licence service answered ${res.status} for ${maskKey(k)}` };
    let body;
    try {
      body = await res.json();
    } catch { // error-ok — an unreadable body is reported as not checked below
      return { ok: false, rejected: false, why: 'the licence service sent an unreadable answer' };
    }
    if (!body || !Array.isArray(body.entitlements)) {
      return { ok: false, rejected: false, why: 'the licence service sent an unreadable answer' };
    }
    return {
      ok: true,
      rejected: false,
      result: {
        ok: true,
        entitlements: body.entitlements.filter((e) => typeof e === 'string'),
        org: typeof body.org === 'string' ? body.org : null,
        expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : null,
      },
    };
  } catch (err) {
    const why = err && err.name === 'AbortError'
      ? `the licence service did not answer in ${timeoutMs}ms`
      : 'the licence service could not be reached';
    return { ok: false, rejected: false, why };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verify a GateTest licence key online and/or an Ed25519 signed offline entitlement token.
 * @param {string} key a GATETEST_API_KEY value or a gtent1.<payload>.<sig> offline token
 * @param {object} [opts]
 * @returns {Promise<{ ok: true, entitlements: string[], org: string|null, expiresAt: string|null, [key: string]: unknown } | { ok: false, reason: string }>}
 */
async function verify(key, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const k = typeof key === 'string' ? key.trim() : '';
  const env = options.env !== undefined ? options.env : process.env;
  const rawOffline = options.offlineToken !== undefined
    ? options.offlineToken
    : (env && typeof env[OFFLINE_TOKEN_ENV_VAR] === 'string' ? env[OFFLINE_TOKEN_ENV_VAR] : '');
  const offlineToken = typeof rawOffline === 'string' ? rawOffline.trim() : '';
  const offlineMode = options.offline === true || (options.offline !== false && Boolean(env && isOffline(env)));

  if (k.startsWith(TOKEN_PREFIX_DOT)) return verifyOffline(k, options, env);
  if (!k && offlineToken) return verifyOffline(offlineToken, options, env);
  if (offlineMode) {
    if (offlineToken) return verifyOffline(offlineToken, options, env);
    return notChecked(k ? 'offline mode enabled and no offline entitlement token supplied' : 'no key supplied');
  }
  if (!k) return notChecked('no key supplied');

  const online = await verifyOnline(k, options);
  if (online.rejected) return { ok: false, reason: 'key rejected' };
  if (online.ok) return online.result;
  if (offlineToken) {
    const fallback = verifyOffline(offlineToken, options, env);
    if (fallback.ok) return fallback;
    return notChecked(`${online.why}; ${fallback.reason.replace(/^not checked: /, '')}`);
  }
  return notChecked(online.why);
}

module.exports = {
  verify,
  maskKey,
  normalizePem,
  parseEntitlementPublicKeys,
  VERIFY_PATH,
  DEFAULT_TIMEOUT_MS,
  OFFLINE_TOKEN_ENV_VAR,
  PUBLIC_KEY_ENV_VAR,
};
