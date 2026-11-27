'use strict';

/**
 * Sovereign Ed25519 Multi-Key Trust Bundle, Rotation, Revocation, and Offline Verification.
 *
 * Pure zero-egress, zero-env, zero-external-dependency trust store for Ed25519
 * DSSE v1 merge attestations. Supports active, retired (valid only for receipts
 * timestamped at or before retirement), and fail-closed revoked keys.
 */

const crypto = require('node:crypto');
const {
  generateAttestationKeypair,
  keyIdForPublicKey,
  verifyMergeAttestation,
} = require('./merge-attestation');

const TRUST_BUNDLE_SCHEMA = 'https://gatetest.io/trust-bundle/v1';
const VALID_KEY_STATUSES = Object.freeze(new Set(['active', 'retired', 'revoked']));
const KEY_ID_RE = /^[0-9a-f]{64}$/;

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function isValidIso(value) {
  return typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

function normalizeIsoTimestamp(value, fieldName) {
  if (value === undefined || value === null) return new Date().toISOString();
  if (!isValidIso(value)) throw new TypeError(`${fieldName} must be a valid ISO-8601 timestamp string`);
  return value;
}

function extractEd25519PublicKey(keypairOrPubPem) {
  let raw = keypairOrPubPem;
  if (raw && typeof raw === 'object' && !('type' in raw) && typeof raw.publicKeyPem === 'string') {
    raw = raw.publicKeyPem;
  }
  if (!raw || (typeof raw !== 'string' && !(typeof raw === 'object' && raw.type === 'public'))) {
    throw new TypeError('Ed25519 public key PEM or keypair object is required');
  }
  let pubKey;
  try {
    pubKey = typeof raw === 'object' && raw.type === 'public' ? raw : crypto.createPublicKey(raw);
  } catch (err) {
    throw new Error(`Invalid Ed25519 public key PEM: ${err.message}`);
  }
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Unsupported trust bundle key type "${pubKey.asymmetricKeyType}"; expected ed25519`);
  }
  const publicKeyPem = pubKey.export({ type: 'spki', format: 'pem' }).toString();
  const keyId = keyIdForPublicKey(pubKey);
  if (
    keypairOrPubPem && typeof keypairOrPubPem === 'object'
    && typeof keypairOrPubPem.keyId === 'string' && keypairOrPubPem.keyId.length > 0
    && !safeHexEqual(keypairOrPubPem.keyId, keyId)
  ) {
    throw new Error(`Provided keyId "${keypairOrPubPem.keyId}" does not match public key fingerprint "${keyId}"`);
  }
  return { keyId, publicKeyPem };
}

function cloneBundle(bundle) {
  return { ...bundle, keys: bundle.keys.map((entry) => ({ ...entry })) };
}

/** Validate structure, Ed25519 SPKI PEMs, SHA-256 keyIds, and key status metadata. */
function validateTrustBundle(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    return { ok: false, reason: 'Trust bundle must be a JSON object' };
  }
  if (bundle.schemaVersion !== 1) {
    return { ok: false, reason: `Unsupported trust bundle schemaVersion "${bundle.schemaVersion}"; expected 1` };
  }
  if (bundle.schema !== TRUST_BUNDLE_SCHEMA) {
    return { ok: false, reason: `Unsupported trust bundle schema "${bundle.schema}"; expected "${TRUST_BUNDLE_SCHEMA}"` };
  }
  if (!Array.isArray(bundle.keys) || bundle.keys.length === 0) {
    return { ok: false, reason: 'Trust bundle must contain a non-empty keys array' };
  }

  const seenKeyIds = new Set();
  let activeCount = 0;
  let retiredCount = 0;
  let revokedCount = 0;

  for (let i = 0; i < bundle.keys.length; i += 1) {
    const entry = bundle.keys[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: `Trust bundle keys[${i}] must be an object` };
    }
    if (typeof entry.keyId !== 'string' || !KEY_ID_RE.test(entry.keyId)) {
      return { ok: false, reason: `Trust bundle keys[${i}] has invalid SHA-256 keyId` };
    }
    if (seenKeyIds.has(entry.keyId)) {
      return { ok: false, reason: `Trust bundle contains duplicate keyId "${entry.keyId}"` };
    }
    seenKeyIds.add(entry.keyId);

    if (typeof entry.publicKeyPem !== 'string' || !entry.publicKeyPem.trim()) {
      return { ok: false, reason: `Trust bundle keys[${i}] missing publicKeyPem` };
    }
    let derivedKeyId;
    try {
      const pubKey = crypto.createPublicKey(entry.publicKeyPem);
      if (pubKey.asymmetricKeyType !== 'ed25519') {
        return { ok: false, reason: `Trust bundle keys[${i}] key type "${pubKey.asymmetricKeyType}" is not ed25519` };
      }
      derivedKeyId = keyIdForPublicKey(pubKey);
    } catch (err) {
      return { ok: false, reason: `Trust bundle keys[${i}] has invalid publicKeyPem: ${err.message}` };
    }
    if (!safeHexEqual(derivedKeyId, entry.keyId)) {
      return { ok: false, reason: `Trust bundle keys[${i}] keyId does not match SHA-256 SPKI fingerprint` };
    }
    if (!VALID_KEY_STATUSES.has(entry.status)) {
      return { ok: false, reason: `Trust bundle keys[${i}] has invalid status "${entry.status}"` };
    }
    if (entry.createdAt !== undefined && !isValidIso(entry.createdAt)) {
      return { ok: false, reason: `Trust bundle keys[${i}] has invalid createdAt timestamp` };
    }
    if (entry.status === 'retired') {
      if (!isValidIso(entry.retiredAt)) {
        return { ok: false, reason: `Retired key "${entry.keyId}" missing valid retiredAt timestamp` };
      }
      retiredCount += 1;
    } else if (entry.status === 'revoked') {
      if (!isValidIso(entry.revokedAt)) {
        return { ok: false, reason: `Revoked key "${entry.keyId}" missing valid revokedAt timestamp` };
      }
      revokedCount += 1;
    } else {
      activeCount += 1;
    }
  }

  return { ok: true, keyCount: bundle.keys.length, activeCount, retiredCount, revokedCount };
}

/** Create a v1 Ed25519 trust bundle seeded with an initial active public key. */
function createTrustBundle(initialKeypairOrPubPem, opts = {}) {
  const { keyId, publicKeyPem } = extractEd25519PublicKey(initialKeypairOrPubPem);
  const createdAt = normalizeIsoTimestamp(opts.createdAt, 'createdAt');
  const label = typeof opts.label === 'string' && opts.label.trim() ? opts.label.trim() : 'primary';
  return {
    schemaVersion: 1,
    schema: TRUST_BUNDLE_SCHEMA,
    createdAt,
    updatedAt: createdAt,
    keys: [{ keyId, publicKeyPem, status: 'active', label, createdAt }],
  };
}

/** Generate a fresh Ed25519 keypair and an initialized trust bundle containing its public key. */
function generateTrustBundleWithKeypair(opts = {}) {
  const keypair = generateAttestationKeypair();
  return { ...keypair, bundle: createTrustBundle(keypair, opts) };
}

/**
 * Immutably rotate a trust bundle to a new active Ed25519 key.
 * Marks prior active key(s) as `retired` (or `revoked` when `opts.revokePrevious` is true).
 */
function rotateTrustBundle(bundle, newKeypairOrPubPem, opts = {}) {
  const validation = validateTrustBundle(bundle);
  if (!validation.ok) throw new Error(`Cannot rotate invalid trust bundle: ${validation.reason}`);
  const { keyId, publicKeyPem } = extractEd25519PublicKey(newKeypairOrPubPem);
  if (bundle.keys.some((entry) => safeHexEqual(entry.keyId, keyId))) {
    throw new Error(`Duplicate keyId "${keyId}" already exists in trust bundle`);
  }

  const rotatedAt = normalizeIsoTimestamp(opts.rotatedAt || opts.now, 'rotatedAt');
  const revokePrevious = opts.revokePrevious === true;
  const reason = typeof opts.reason === 'string' && opts.reason.trim() ? opts.reason.trim() : 'revoked during key rotation';
  const label = typeof opts.label === 'string' && opts.label.trim() ? opts.label.trim() : `rotated-${keyId.slice(0, 12)}`;

  const next = cloneBundle(bundle);
  next.keys = next.keys.map((entry) => {
    if (entry.status !== 'active') return entry;
    return revokePrevious
      ? { ...entry, status: 'revoked', revokedAt: rotatedAt, reason }
      : { ...entry, status: 'retired', retiredAt: rotatedAt };
  });
  next.keys.push({ keyId, publicKeyPem, status: 'active', label, createdAt: rotatedAt });
  next.updatedAt = rotatedAt;
  return next;
}

/** Immutably revoke an existing key in a trust bundle; fails closed if keyId is not found. */
function revokeTrustKey(bundle, keyId, reason, opts = {}) {
  const validation = validateTrustBundle(bundle);
  if (!validation.ok) throw new Error(`Cannot revoke key in invalid trust bundle: ${validation.reason}`);
  if (typeof keyId !== 'string' || !keyId.trim()) throw new TypeError('keyId must be a non-empty string');
  if (typeof reason !== 'string' || !reason.trim()) throw new TypeError('Revocation reason must be a non-empty string');

  const targetId = keyId.trim();
  const idx = bundle.keys.findIndex((entry) => safeHexEqual(entry.keyId, targetId));
  if (idx === -1) throw new Error(`Key "${targetId}" not found in trust bundle`);

  const revokedAt = normalizeIsoTimestamp(opts.revokedAt || opts.now, 'revokedAt');
  const next = cloneBundle(bundle);
  next.keys[idx] = { ...next.keys[idx], status: 'revoked', revokedAt, reason: reason.trim() };
  next.updatedAt = revokedAt;
  return next;
}

/**
 * Offline verification of a DSSE v1 Ed25519 merge attestation against a multi-key trust bundle.
 * Fail-closed on malformed bundles, unknown keys, revoked keys, and post-retirement timestamps.
 */
function verifyWithTrustBundle(envelope, bundle, expected = {}) {
  const validation = validateTrustBundle(bundle);
  if (!validation.ok) return { ok: false, status: 'invalid', reason: `Malformed trust bundle: ${validation.reason}` };
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, status: 'invalid', reason: 'Attestation is not a valid DSSE envelope object' };
  }
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) {
    return { ok: false, status: 'invalid', reason: 'DSSE envelope missing signatures array' };
  }

  const sigKeyIds = envelope.signatures
    .filter((s) => s && typeof s === 'object' && typeof s.keyid === 'string' && s.keyid.length > 0)
    .map((s) => s.keyid);
  if (sigKeyIds.length === 0) return { ok: false, status: 'invalid', reason: 'DSSE envelope signatures missing keyid' };

  const matchedEntries = [];
  for (const sigKeyId of sigKeyIds) {
    const entry = bundle.keys.find((k) => safeHexEqual(k.keyId, sigKeyId));
    if (entry && !matchedEntries.includes(entry)) matchedEntries.push(entry);
  }
  if (matchedEntries.length === 0) {
    return { ok: false, status: 'invalid', keyId: sigKeyIds[0], reason: `Unknown signing keyid "${sigKeyIds[0]}": not found in trust bundle` };
  }

  const revokedEntry = matchedEntries.find((entry) => entry.status === 'revoked');
  if (revokedEntry) {
    const detail = revokedEntry.reason ? ` (${revokedEntry.reason})` : '';
    return {
      ok: false,
      status: 'revoked',
      keyId: revokedEntry.keyId,
      keyStatus: 'revoked',
      reason: `Signing key has been revoked: ${revokedEntry.keyId}${detail}`,
    };
  }

  let lastFailure = null;
  for (const entry of matchedEntries) {
    const verified = verifyMergeAttestation(envelope, entry.publicKeyPem, expected);
    if (!verified.ok) {
      lastFailure = { ...verified, keyId: entry.keyId, keyStatus: entry.status };
      continue;
    }
    if (entry.status === 'retired') {
      const ts = verified.statement && verified.statement.predicate && verified.statement.predicate.timestamp;
      const attMs = typeof ts === 'string' ? Date.parse(ts) : NaN;
      const retiredMs = Date.parse(entry.retiredAt);
      if (!Number.isFinite(attMs) || !Number.isFinite(retiredMs)) {
        lastFailure = {
          ok: false, status: 'invalid', keyId: entry.keyId, keyStatus: 'retired',
          reason: 'Attestation missing valid timestamp required to verify retired signing key',
        };
        continue;
      }
      if (attMs > retiredMs) {
        lastFailure = {
          ok: false, status: 'invalid', keyId: entry.keyId, keyStatus: 'retired',
          reason: `Attestation timestamp (${ts}) post-dates key retirement (${entry.retiredAt})`,
        };
        continue;
      }
      return { ...verified, keyStatus: 'retired', retiredAt: entry.retiredAt };
    }
    return { ...verified, keyStatus: 'active' };
  }

  return lastFailure || { ok: false, status: 'invalid', reason: 'Trust bundle attestation verification failed' };
}

module.exports = {
  TRUST_BUNDLE_SCHEMA,
  VALID_KEY_STATUSES,
  createTrustBundle,
  generateTrustBundleWithKeypair,
  rotateTrustBundle,
  revokeTrustKey,
  validateTrustBundle,
  verifyWithTrustBundle,
};
