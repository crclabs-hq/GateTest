'use strict';

/**
 * Offline Ed25519 Signed Air-Gap Enterprise License & Pack Entitlement Verifier.
 * Zero-egress DSSE v1 PAE verification, key rotation/revocation, grace-period
 * tracking, and symlink-safe atomic file reads (O_NOFOLLOW + fstat).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const LICENSE_PAYLOAD_TYPE = 'application/vnd.gatetest.license+json';
const LICENSE_SCHEMA_VERSION = '1.0';
const VALID_TIERS = Object.freeze(['sovereign-appliance', 'agency-fleet', 'enterprise-airgap']);
const VALID_TIER_SET = new Set(VALID_TIERS);
const DEFAULT_GRACE_DAYS = 30;
const MAX_GRACE_DAYS = 365;
const MAX_LICENSE_BYTES = 64 * 1024;
const OSS_CORE_PACK = 'core';
const MS_PER_DAY = 86400000;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const PACK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/** Deterministic canonical JSON with sorted keys at every level. */
function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

/** Official DSSE v1 Pre-Authentication Encoding (PAE). */
function dssePae(payloadType, payloadBuf) {
  if (typeof payloadType !== 'string' || payloadType.length === 0) {
    throw new TypeError('DSSE payloadType must be a non-empty string');
  }
  const ptBuf = Buffer.from(payloadType, 'utf8');
  const bodyBuf = Buffer.isBuffer(payloadBuf)
    ? payloadBuf
    : (payloadBuf instanceof Uint8Array ? Buffer.from(payloadBuf) : Buffer.from(String(payloadBuf), 'utf8'));
  return Buffer.concat([
    Buffer.from(`DSSEv1 ${ptBuf.length} `, 'ascii'), ptBuf,
    Buffer.from(` ${bodyBuf.length} `, 'ascii'), bodyBuf,
  ]);
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) {
    return null;
  }
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function safeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function toEd25519PublicKey(keyPemOrObj) {
  const keyObj = (keyPemOrObj && typeof keyPemOrObj === 'object' && keyPemOrObj.type === 'public')
    ? keyPemOrObj
    : crypto.createPublicKey(keyPemOrObj);
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Unsupported key type "${keyObj.asymmetricKeyType}"; expected ed25519`);
  }
  return keyObj;
}

/** Deterministic SHA-256 hex fingerprint of SPKI DER public key bytes. */
function keyIdForPublicKey(publicKeyPemOrObj) {
  const der = toEd25519PublicKey(publicKeyPemOrObj).export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}

function parseIsoTimestamp(val) {
  if (typeof val !== 'string' || !ISO_TS_RE.test(val)) return null;
  const ms = Date.parse(val);
  return Number.isFinite(ms) ? ms : null;
}

function parseNow(now) {
  if (now === undefined || now === null) return Date.now();
  if (now instanceof Date) return Number.isFinite(now.getTime()) ? now.getTime() : null;
  if (typeof now === 'number') return Number.isFinite(now) ? now : null;
  if (typeof now === 'string') return parseIsoTimestamp(now);
  return null;
}

function isCleanStr(val, maxLen) {
  return typeof val === 'string' && val.trim().length > 0 && val.length <= maxLen && !CONTROL_CHAR_RE.test(val);
}

function validateLicensePayload(payload) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, errors: ['License payload must be a JSON object'] };
  }
  if (payload.schemaVersion !== LICENSE_SCHEMA_VERSION) {
    errors.push(`Unsupported schemaVersion "${payload.schemaVersion}"; expected "${LICENSE_SCHEMA_VERSION}"`);
  }
  if (!isCleanStr(payload.licenseId, 128)) errors.push('licenseId must be a non-empty string (max 128 chars)');
  if (!isCleanStr(payload.customerOrg, 256)) errors.push('customerOrg must be a non-empty string (max 256 chars)');
  if (typeof payload.tier !== 'string' || !VALID_TIER_SET.has(payload.tier)) {
    errors.push(`Invalid tier "${payload.tier}"; expected one of: ${VALID_TIERS.join(', ')}`);
  }
  if (!Array.isArray(payload.entitledPacks) || payload.entitledPacks.length === 0) {
    errors.push('entitledPacks must be a non-empty array of pack IDs or ["*"]');
  } else {
    const seen = new Set();
    for (const pack of payload.entitledPacks) {
      if (typeof pack !== 'string' || (pack !== '*' && !PACK_ID_RE.test(pack))) {
        errors.push(`Invalid pack ID "${String(pack)}" in entitledPacks`);
      } else if (seen.has(pack)) {
        errors.push(`Duplicate pack ID "${pack}" in entitledPacks`);
      } else {
        seen.add(pack);
      }
    }
  }
  if (!Number.isInteger(payload.maxRepos) || payload.maxRepos < 1) errors.push('maxRepos must be a positive integer');
  const issuedAtMs = parseIsoTimestamp(payload.issuedAt);
  const notBeforeMs = parseIsoTimestamp(payload.notBefore);
  const expiresAtMs = parseIsoTimestamp(payload.expiresAt);
  if (issuedAtMs === null) errors.push('issuedAt must be a valid ISO-8601 timestamp');
  if (notBeforeMs === null) errors.push('notBefore must be a valid ISO-8601 timestamp');
  if (expiresAtMs === null) errors.push('expiresAt must be a valid ISO-8601 timestamp');
  if (notBeforeMs !== null && expiresAtMs !== null && expiresAtMs <= notBeforeMs) {
    errors.push('expiresAt must be strictly after notBefore');
  }
  if (!Number.isInteger(payload.graceDays) || payload.graceDays < 0 || payload.graceDays > MAX_GRACE_DAYS) {
    errors.push(`graceDays must be an integer between 0 and ${MAX_GRACE_DAYS}`);
  }
  if (!isCleanStr(payload.keyId, 128)) errors.push('keyId must be a non-empty string (max 128 chars)');
  return { valid: errors.length === 0, errors, timestamps: { issuedAtMs, notBeforeMs, expiresAtMs } };
}

function makeResult(overrides) {
  return {
    status: 'INVALID', ok: false, daysRemaining: null, graceDaysRemaining: null,
    entitledPacks: [], customerOrg: null, tier: null, keyId: null,
    licenseId: null, maxRepos: null, issuedAt: null, notBefore: null, expiresAt: null,
    errors: [], warnings: [],
    ...overrides,
  };
}

function resolveTrustedKeyStore(opts) {
  const map = new Map();
  let singleKey = null;
  const errors = [];

  if (opts.trustedKeys !== undefined && opts.trustedKeys !== null) {
    const entries = opts.trustedKeys instanceof Map
      ? [...opts.trustedKeys.entries()]
      : (typeof opts.trustedKeys === 'object' && !Array.isArray(opts.trustedKeys)
        ? Object.entries(opts.trustedKeys) : null);
    if (!entries) {
      errors.push('trustedKeys must be a plain object or Map of keyId to Ed25519 public key');
    } else {
      for (const [id, pem] of entries) {
        if (!isCleanStr(id, 128)) { errors.push(`Invalid keyId "${String(id)}" in trustedKeys`); continue; }
        try { map.set(id, toEd25519PublicKey(pem)); }
        catch (err) { errors.push(`Invalid trusted public key for "${id}": ${err.message}`); }
      }
    }
  }

  if (opts.publicKeyPem !== undefined && opts.publicKeyPem !== null) {
    try {
      const pubObj = toEd25519PublicKey(opts.publicKeyPem);
      const fp = keyIdForPublicKey(pubObj);
      if (!map.has(fp)) map.set(fp, pubObj);
      if (opts.trustedKeys === undefined || opts.trustedKeys === null) singleKey = pubObj;
    } catch (err) {
      errors.push(`Invalid publicKeyPem: ${err.message}`);
    }
  }
  return { map, singleKey, errors };
}

/** Validate and sign a license payload into a DSSE v1 Ed25519 envelope. */
function issueLicense(payload, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('License payload must be an object');
  }
  const { privateKeyPem, keyId } = options || {};
  if (!privateKeyPem) throw new TypeError('Ed25519 privateKeyPem is required to issue a license');
  const privKey = (typeof privateKeyPem === 'object' && privateKeyPem.type === 'private')
    ? privateKeyPem : crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Unsupported private key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  }
  if (keyId && payload.keyId && !safeStringEqual(String(keyId), String(payload.keyId))) {
    throw new Error('Conflicting keyId between payload and signing options');
  }

  const resolvedKeyId = keyId || payload.keyId || keyIdForPublicKey(crypto.createPublicKey(privKey));
  const issuedAt = payload.issuedAt !== undefined ? payload.issuedAt : new Date().toISOString();
  const normalized = {
    schemaVersion: payload.schemaVersion !== undefined ? payload.schemaVersion : LICENSE_SCHEMA_VERSION,
    licenseId: payload.licenseId,
    customerOrg: payload.customerOrg,
    tier: payload.tier,
    entitledPacks: Array.isArray(payload.entitledPacks) ? [...payload.entitledPacks] : payload.entitledPacks,
    maxRepos: payload.maxRepos,
    issuedAt,
    notBefore: payload.notBefore !== undefined ? payload.notBefore : issuedAt,
    expiresAt: payload.expiresAt,
    graceDays: payload.graceDays !== undefined ? payload.graceDays : DEFAULT_GRACE_DAYS,
    keyId: resolvedKeyId,
  };

  const validation = validateLicensePayload(normalized);
  if (!validation.valid) throw new Error(`Invalid license payload: ${validation.errors.join('; ')}`);

  const payloadBuf = Buffer.from(canonicalJson(normalized), 'utf8');
  const sig = crypto.sign(null, dssePae(LICENSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return {
    payloadType: LICENSE_PAYLOAD_TYPE,
    payload: payloadBuf.toString('base64'),
    signatures: [{ keyid: resolvedKeyId, sig }],
  };
}

function verifyEnvelopeSignature(envelope, payloadBuf, store, revokedSet) {
  const pae = dssePae(envelope.payloadType, payloadBuf);
  let sawRevoked = null;
  let sawUnknownKey = false;
  for (const entry of envelope.signatures) {
    if (!entry || typeof entry !== 'object' || !isCleanStr(entry.keyid, 128)) continue;
    if (revokedSet.has(entry.keyid)) { sawRevoked = entry.keyid; continue; }
    const pubKey = store.map.has(entry.keyid) ? store.map.get(entry.keyid) : store.singleKey;
    if (!pubKey) { sawUnknownKey = true; continue; }
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try {
      if (crypto.verify(null, pae, pubKey, sigBuf)) return { ok: true, keyId: entry.keyid };
    } catch { /* invalid key/sig encoding fails verification */ }
  }
  if (sawRevoked) {
    return { ok: false, keyId: sawRevoked, error: `License signing key "${sawRevoked}" has been revoked` };
  }
  return {
    ok: false, keyId: null,
    error: sawUnknownKey ? 'No signature matches a trusted keyId' : 'DSSE Ed25519 cryptographic signature verification failed',
  };
}

/** Offline DSSE v1 Ed25519 verification with key rotation, revocation, and grace period. */
function verifyLicense(envelope, options = {}) {
  if (envelope === null || envelope === undefined) {
    return makeResult({ status: 'NOT_PRESENT', errors: ['No license envelope provided'] });
  }
  if (typeof envelope !== 'object' || Array.isArray(envelope)) {
    return makeResult({ errors: ['License envelope must be a JSON object'] });
  }
  if (envelope.payloadType !== LICENSE_PAYLOAD_TYPE) {
    return makeResult({ errors: [`Unsupported DSSE payloadType "${String(envelope.payloadType)}"`] });
  }
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return makeResult({ errors: ['DSSE envelope payload is missing or not canonical base64'] });
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) {
    return makeResult({ errors: ['DSSE envelope must contain at least one signature'] });
  }

  const opts = options || {};
  const nowMs = parseNow(opts.now);
  if (nowMs === null) return makeResult({ errors: ['Invalid verification timestamp (now)'] });

  const store = resolveTrustedKeyStore(opts);
  if (store.errors.length > 0) return makeResult({ errors: store.errors });
  if (store.map.size === 0 && !store.singleKey) {
    return makeResult({ errors: ['No trusted Ed25519 public key configured'] });
  }

  const revokedSet = new Set(opts.revokedKeyIds ? [...opts.revokedKeyIds].map(String) : []);
  const sigCheck = verifyEnvelopeSignature(envelope, payloadBuf, store, revokedSet);
  if (!sigCheck.ok) return makeResult({ keyId: sigCheck.keyId, errors: [sigCheck.error] });

  let parsed;
  try { parsed = JSON.parse(payloadBuf.toString('utf8')); }
  catch (err) { return makeResult({ errors: [`Decoded license payload is not valid JSON: ${err.message}`] }); }

  const validation = validateLicensePayload(parsed);
  if (!validation.valid) return makeResult({ errors: validation.errors });
  if (!safeStringEqual(parsed.keyId, sigCheck.keyId)) {
    return makeResult({ errors: ['Payload keyId does not match the verified DSSE signature keyid'] });
  }
  if (revokedSet.has(parsed.keyId)) {
    return makeResult({ keyId: parsed.keyId, errors: [`License signing key "${parsed.keyId}" has been revoked`] });
  }

  const meta = {
    customerOrg: parsed.customerOrg, tier: parsed.tier, keyId: parsed.keyId,
    licenseId: parsed.licenseId, maxRepos: parsed.maxRepos,
    issuedAt: parsed.issuedAt, notBefore: parsed.notBefore, expiresAt: parsed.expiresAt,
  };
  const { notBeforeMs, expiresAtMs } = validation.timestamps;
  if (nowMs < notBeforeMs) {
    return makeResult({ ...meta, status: 'INVALID', ok: false, errors: [`License is not valid before ${parsed.notBefore}`] });
  }
  if (nowMs <= expiresAtMs) {
    return makeResult({
      ...meta, status: 'VALID', ok: true,
      daysRemaining: Math.ceil((expiresAtMs - nowMs) / MS_PER_DAY),
      graceDaysRemaining: parsed.graceDays,
      entitledPacks: [...parsed.entitledPacks],
    });
  }

  const graceEndMs = expiresAtMs + (parsed.graceDays * MS_PER_DAY);
  if (parsed.graceDays > 0 && nowMs <= graceEndMs) {
    const graceDaysRemaining = Math.ceil((graceEndMs - nowMs) / MS_PER_DAY);
    return makeResult({
      ...meta, status: 'GRACE_WARNING', ok: true, daysRemaining: 0, graceDaysRemaining,
      entitledPacks: [...parsed.entitledPacks],
      warnings: [`License expired on ${parsed.expiresAt}; operating in offline grace period (${graceDaysRemaining} day(s) remaining)`],
    });
  }
  return makeResult({
    ...meta, status: 'EXPIRED', ok: false, daysRemaining: 0, graceDaysRemaining: 0, entitledPacks: [],
    errors: [`License expired on ${parsed.expiresAt} and offline grace period has ended`],
  });
}

function readBoundedRegularFile(filePath, maxBytes) {
  let fd;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW); }
  catch (err) { return { ok: false, code: (err && err.code) || 'ERR_OPEN' }; }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, code: 'ENOTFILE' };
    if (stat.size > maxBytes) return { ok: false, code: 'EFBIG' };
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(Math.min(8192, maxBytes + 1));
    while (total <= maxBytes) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, (maxBytes + 1) - total), null);
      if (n === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
    }
    if (total > maxBytes) return { ok: false, code: 'EFBIG' };
    return { ok: true, content: Buffer.concat(chunks, total).toString('utf8') };
  } catch (err) {
    return { ok: false, code: (err && err.code) || 'ERR_READ' };
  } finally {
    try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
  }
}

/** Symlink-safe atomic license file reader (O_NOFOLLOW + fstat + 64 KiB cap). */
function readLicenseFile(filePath, opts = {}) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    return makeResult({ errors: ['License file path must be a non-empty string'] });
  }
  const cap = opts && Number.isInteger(opts.maxBytes) && opts.maxBytes > 0
    ? Math.min(opts.maxBytes, MAX_LICENSE_BYTES) : MAX_LICENSE_BYTES;

  const readRes = readBoundedRegularFile(path.resolve(filePath), cap);
  if (!readRes.ok) {
    if (readRes.code === 'ENOENT') return makeResult({ status: 'NOT_PRESENT', errors: ['License file not found'] });
    if (readRes.code === 'ELOOP') return makeResult({ errors: ['License path is a symlink and was rejected (O_NOFOLLOW)'] });
    if (readRes.code === 'ENOTFILE') return makeResult({ errors: ['License path is not a regular file'] });
    if (readRes.code === 'EFBIG') return makeResult({ errors: [`License file exceeds maximum allowed size of ${cap} bytes`] });
    return makeResult({ errors: [`Unable to read license file (${readRes.code})`] });
  }

  let envelope;
  try { envelope = JSON.parse(readRes.content); }
  catch (err) { return makeResult({ errors: [`License file contains malformed JSON: ${err.message}`] }); }
  return verifyLicense(envelope, opts);
}

/** Check whether a pack is entitled. OSS 'core' is always entitled; commercial packs fail closed. */
function checkPackEntitlement(verificationResult, packId) {
  const status = (verificationResult && typeof verificationResult.status === 'string')
    ? verificationResult.status : 'NOT_PRESENT';
  if (typeof packId !== 'string' || packId.trim().length === 0) {
    return {
      entitled: false, packId: '', reason: 'invalid-pack-id', verdict: 'NOT CHECKED', status,
      guidance: 'Specify a valid pack identifier to check offline appliance entitlement.',
    };
  }
  const id = packId.trim();
  if (id === OSS_CORE_PACK) {
    return { entitled: true, packId: id, reason: 'oss-core', verdict: 'PASSED', status, guidance: null };
  }

  const isActive = Boolean(
    verificationResult && verificationResult.ok === true
    && (status === 'VALID' || status === 'GRACE_WARNING')
    && Array.isArray(verificationResult.entitledPacks)
  );
  if (!isActive) {
    const reason = status === 'EXPIRED'
      ? 'license-expired' : (status === 'NOT_PRESENT' ? 'license-not-present' : 'license-invalid');
    return {
      entitled: false, packId: id, reason, verdict: 'NOT CHECKED', status,
      guidance: `Commercial pack "${id}" requires a valid offline Ed25519 appliance license. Install or renew your signed license file locally and re-run verification (no network connection required).`,
    };
  }

  const exact = verificationResult.entitledPacks.includes(id);
  const wildcard = verificationResult.entitledPacks.includes('*');
  if (exact || wildcard) {
    return {
      entitled: true, packId: id, reason: exact ? 'pack-entitled' : 'wildcard-entitled', verdict: 'PASSED', status,
      guidance: status === 'GRACE_WARNING'
        ? `License is in its offline grace period (${verificationResult.graceDaysRemaining} day(s) remaining). Replace the local signed license file before expiry.`
        : null,
    };
  }
  return {
    entitled: false, packId: id, reason: 'pack-not-entitled', verdict: 'NOT CHECKED', status,
    guidance: `Current appliance license (${verificationResult.tier || 'unlicensed'}) does not include pack "${id}". Request an updated offline Ed25519 license file covering "${id}" and replace the local file.`,
  };
}

module.exports = {
  LICENSE_PAYLOAD_TYPE, LICENSE_SCHEMA_VERSION, VALID_TIERS,
  DEFAULT_GRACE_DAYS, MAX_LICENSE_BYTES, OSS_CORE_PACK,
  canonicalJson, dssePae, keyIdForPublicKey,
  issueLicense, verifyLicense, readLicenseFile, checkPackEntitlement,
};
