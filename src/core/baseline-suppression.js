'use strict';

/**
 * Cryptographically Signed, Expiry-Bounded Baseline Suppression & Diff-Aware
 * Finding Engine (`src/core/baseline-suppression.js`).
 *
 * - Line-shift-resistant SHA-256 fingerprints over `{ ruleId, file, symbol, snippetNormalized }`.
 * - Mandatory `approver`, `reason` (>= 8 chars), and bounded future `expiresAt` (<= 90 days).
 * - Non-suppressible secret rule families (`secrets:`, `secret-`, `private-key`) refused by default.
 * - Offline Ed25519 DSSE v1 signing/verification via `node:crypto` + GateTest's DSSE PAE primitives.
 * - Atomic `O_RDONLY | O_NOFOLLOW` + `fstatSync` baseline file loading (zero TOCTOU).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const { canonicalJson } = require('./report-provenance');
const { dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { repoRelative, toPosix } = require('./repo-path');
const { isValidIsoDate } = require('./onboarding-mode');

const BASELINE_SCHEMA_VERSION = 1;
const BASELINE_PAYLOAD_TYPE = 'application/vnd.gatetest.baseline+json';
const MAX_TTL_DAYS = 90;
const MIN_REASON_LENGTH = 8;
const MAX_BASELINE_BYTES = 16 * 1024 * 1024;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const NON_SUPPRESSIBLE_PREFIXES = Object.freeze(['secrets:', 'secret-', 'private-key']);

const sha256Hex = (data) => crypto.createHash('sha256').update(data, 'utf8').digest('hex');
const extractRuleId = (f) => (f && typeof f === 'object' ? String(f.ruleId ?? f.rule ?? f.id ?? f.name ?? '').trim() : '');
const normalizeSnippet = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');
const toPublicKeyObject = (k) => (k && typeof k === 'object' && k.type === 'public' ? k : crypto.createPublicKey(k));

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function resolveNowMs(now) {
  if (now === undefined || now === null) return Date.now();
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (typeof now === 'string' && Number.isFinite(Date.parse(now))) return Date.parse(now);
  throw new TypeError('Invalid opts.now timestamp');
}

function normalizeFile(filePath, projectRoot) {
  let raw = String(filePath ?? '').trim();
  if (!raw) return '';
  if (projectRoot) {
    const rel = repoRelative(projectRoot, raw);
    if (rel && !rel.startsWith('..')) raw = rel;
  }
  return toPosix(raw).replace(/^\.\//, '').replace(/\/+/g, '/');
}

function isNonSuppressibleRule(ruleId) {
  const lower = String(ruleId || '').trim().toLowerCase();
  return Boolean(lower) && NON_SUPPRESSIBLE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function isDsseEnvelope(val) {
  return Boolean(
    val && typeof val === 'object' && !Array.isArray(val)
    && typeof val.payloadType === 'string' && typeof val.payload === 'string'
    && Array.isArray(val.signatures)
  );
}

/** Deterministic, line-shift-resistant SHA-256 fingerprint for a finding. */
function computeFindingFingerprint(finding, opts = {}) {
  if (!finding || typeof finding !== 'object') throw new TypeError('finding must be a non-null object');
  return sha256Hex(canonicalJson({
    ruleId: extractRuleId(finding),
    file: normalizeFile(finding.file ?? finding.filePath ?? finding.path ?? '', opts.projectRoot),
    symbol: String(finding.symbol ?? '').trim(),
    snippetNormalized: normalizeSnippet(finding.snippet ?? finding.code ?? ''),
  }));
}

function validateExpiryWindow(expiresAt, nowMs) {
  if (typeof expiresAt !== 'string' || !isValidIsoDate(expiresAt, { allowTime: true })) {
    throw new Error('expiresAt must be a valid ISO-8601 date or UTC/offset timestamp');
  }
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) throw new Error('expiresAt could not be parsed as a finite timestamp');
  if (expMs <= nowMs) throw new Error(`expiresAt (${expiresAt}) must be strictly in the future`);
  if (expMs > nowMs + MAX_TTL_DAYS * MS_PER_DAY) {
    throw new Error(`expiresAt (${expiresAt}) exceeds maximum allowed TTL of ${MAX_TTL_DAYS} days`);
  }
  return expMs;
}

/** Create a fail-closed, expiry-bounded baseline manifest from findings. */
function createBaselineManifest(findings, opts = {}) {
  if (!Array.isArray(findings)) throw new TypeError('findings must be an array');
  if (!opts || typeof opts !== 'object') throw new TypeError('opts object with approver, reason, and expiresAt is required');

  const approver = typeof opts.approver === 'string' ? opts.approver.trim() : '';
  if (!approver) throw new Error('approver must be a non-empty string');
  const reason = typeof opts.reason === 'string' ? opts.reason.trim() : '';
  if (reason.length < MIN_REASON_LENGTH) throw new Error(`reason must be at least ${MIN_REASON_LENGTH} characters`);

  const nowMs = resolveNowMs(opts.now);
  const expMs = validateExpiryWindow(opts.expiresAt, nowMs);
  const allowSecretSuppression = opts.allowSecretSuppression === true;
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(expMs).toISOString();

  const entryMap = new Map();
  for (const finding of findings) {
    if (!finding || typeof finding !== 'object') throw new TypeError('every finding must be an object');
    const ruleId = extractRuleId(finding);
    if (!ruleId) throw new Error('every finding must have a non-empty ruleId');
    if (isNonSuppressibleRule(ruleId) && !allowSecretSuppression) {
      throw new Error(`Rule "${ruleId}" belongs to a non-suppressible secret family; set allowSecretSuppression: true only with explicit security audit approval`);
    }
    const fingerprint = computeFindingFingerprint(finding, opts);
    const existing = entryMap.get(fingerprint);
    if (existing) {
      existing.count += 1;
    } else {
      entryMap.set(fingerprint, {
        fingerprint, ruleId,
        file: normalizeFile(finding.file ?? finding.filePath ?? finding.path ?? '', opts.projectRoot),
        symbol: String(finding.symbol ?? '').trim(),
        snippetNormalized: normalizeSnippet(finding.snippet ?? finding.code ?? ''),
        approver, reason, createdAt, expiresAt, count: 1,
      });
    }
  }

  return {
    schemaVersion: BASELINE_SCHEMA_VERSION, createdAt, expiresAt, approver, reason, allowSecretSuppression,
    entries: Array.from(entryMap.values()).sort((a, b) => a.fingerprint.localeCompare(b.fingerprint)),
  };
}

function validateManifestShape(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return 'Baseline manifest must be a JSON object';
  if (manifest.schemaVersion !== BASELINE_SCHEMA_VERSION) return `Unsupported baseline schemaVersion "${manifest.schemaVersion}"`;
  if (typeof manifest.approver !== 'string' || !manifest.approver.trim()) return 'Baseline manifest missing non-empty approver';
  if (typeof manifest.reason !== 'string' || manifest.reason.trim().length < MIN_REASON_LENGTH) {
    return `Baseline manifest reason must be at least ${MIN_REASON_LENGTH} characters`;
  }
  if (!Array.isArray(manifest.entries)) return 'Baseline manifest missing entries array';
  return null;
}

/** Wrap and sign a baseline manifest as an Ed25519 DSSE v1 envelope. */
function signBaselineManifest(manifest, privateKeyPem) {
  const shapeErr = validateManifestShape(manifest);
  if (shapeErr) throw new Error(shapeErr);
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');

  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Unsupported baseline signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  }
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(manifest), 'utf8');
  const sig = crypto.sign(null, dssePae(BASELINE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');

  return {
    payloadType: BASELINE_PAYLOAD_TYPE,
    payload: payloadBuf.toString('base64'),
    signatures: [{ keyid, sig }],
  };
}

/** Offline Ed25519 DSSE v1 verification of a signed baseline envelope. */
function verifyBaselineSignature(envelope, publicKeyPem) {
  if (!isDsseEnvelope(envelope)) return { ok: false, status: 'invalid', manifest: null, reason: 'Baseline is not a valid DSSE envelope' };
  if (!publicKeyPem) return { ok: false, status: 'not-checked', manifest: null, reason: 'No trusted Ed25519 public key provided' };
  if (envelope.payloadType !== BASELINE_PAYLOAD_TYPE) {
    return { ok: false, status: 'invalid', manifest: null, reason: `Unsupported DSSE payloadType "${envelope.payloadType}"` };
  }
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return { ok: false, status: 'invalid', manifest: null, reason: 'DSSE payload is missing or not canonical base64' };
  if (envelope.signatures.length === 0) return { ok: false, status: 'invalid', manifest: null, reason: 'DSSE envelope contains no signatures' };

  let pubKey;
  let expectedKeyId;
  try {
    pubKey = toPublicKeyObject(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') {
      return { ok: false, status: 'invalid', manifest: null, reason: `Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"` };
    }
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) {
    return { ok: false, status: 'invalid', manifest: null, reason: `Invalid public key: ${err.message}` };
  }

  const matching = envelope.signatures.filter((e) => e && typeof e === 'object' && safeHexEqual(e.keyid, expectedKeyId));
  if (matching.length === 0) {
    return { ok: false, status: 'invalid', manifest: null, reason: `No signature matches trusted public key "${expectedKeyId}"` };
  }

  const pae = dssePae(envelope.payloadType, payloadBuf);
  let verified = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try {
      if (crypto.verify(null, pae, pubKey, sigBuf)) { verified = true; break; }
    } catch (err) {
      return { ok: false, status: 'invalid', manifest: null, reason: `Ed25519 verification error: ${err.message}` };
    }
  }
  if (!verified) return { ok: false, status: 'invalid', manifest: null, reason: 'Ed25519 cryptographic signature verification failed' };

  let manifest;
  try { manifest = JSON.parse(payloadBuf.toString('utf8')); } catch (err) {
    return { ok: false, status: 'invalid', manifest: null, reason: `Decoded baseline payload is not valid JSON: ${err.message}` };
  }
  const shapeErr = validateManifestShape(manifest);
  if (shapeErr) return { ok: false, status: 'invalid', manifest: null, reason: shapeErr };

  return { ok: true, status: 'verified', keyId: expectedKeyId, manifest, reason: `DSSE v1 Ed25519 baseline signature verified (keyid=${expectedKeyId})` };
}

function buildResult(totalFindings, s) {
  return {
    active: s.active,
    suppressed: s.suppressed,
    expiredSuppressions: s.expiredSuppressions,
    refusedSuppressions: s.refusedSuppressions,
    staleEntries: s.staleEntries,
    signatureVerified: s.signatureVerified,
    signatureValid: s.signatureValid,
    ...(s.signatureReason ? { signatureReason: s.signatureReason } : {}),
    summary: {
      totalFindings,
      activeCount: s.active.length,
      suppressedCount: s.suppressed.length,
      expiredCount: s.expiredSuppressions.length,
      refusedCount: s.refusedSuppressions.length,
      staleCount: s.staleEntries.length,
      signatureVerified: s.signatureVerified,
      signatureValid: s.signatureValid,
      evaluatedAt: new Date(s.nowMs).toISOString(),
    },
  };
}

/** Evaluate findings against a baseline manifest or signed DSSE envelope. */
function applyBaselineSuppressions(findings, baseline, opts = {}) {
  const list = Array.isArray(findings) ? findings : [];
  const nowMs = resolveNowMs(opts.now);
  const requireSig = Boolean(opts.publicKeyPem || opts.requireSignature);

  const failClosed = (signatureValid, signatureReason) => buildResult(list.length, {
    active: list.slice(), suppressed: [], expiredSuppressions: [], refusedSuppressions: [], staleEntries: [],
    signatureVerified: false, signatureValid, signatureReason, nowMs,
  });

  if (!baseline || typeof baseline !== 'object') {
    return failClosed(requireSig ? false : null, requireSig ? 'Baseline missing while signature is required' : null);
  }

  let manifest;
  let signatureVerified = false;
  let signatureValid = null;
  let signatureReason = null;

  if (requireSig || isDsseEnvelope(baseline)) {
    const ver = verifyBaselineSignature(baseline, opts.publicKeyPem);
    if (!ver.ok) return failClosed(false, ver.reason);
    manifest = ver.manifest;
    signatureVerified = true;
    signatureValid = true;
    signatureReason = ver.reason;
  } else {
    const shapeErr = validateManifestShape(baseline);
    if (shapeErr) return failClosed(null, shapeErr);
    manifest = baseline;
  }

  const trackers = new Map();
  for (const entry of manifest.entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.fingerprint !== 'string' || !entry.fingerprint) continue;
    const allowed = Number.isInteger(entry.count) && entry.count > 0 ? entry.count : 1;
    const prev = trackers.get(entry.fingerprint);
    if (prev) prev.remainingCount += allowed;
    else trackers.set(entry.fingerprint, { entry, remainingCount: allowed, matchedCount: 0 });
  }

  const active = [];
  const suppressed = [];
  const expiredSuppressions = [];
  const refusedSuppressions = [];
  const allowSecrets = opts.allowSecretSuppression === true && manifest.allowSecretSuppression === true;
  const refuse = (tracker, finding, fp, reason) => {
    tracker.matchedCount += 1;
    active.push(finding);
    refusedSuppressions.push({ finding, baselineEntry: tracker.entry, fingerprint: fp, reason });
  };

  for (const finding of list) {
    const fp = computeFindingFingerprint(finding, opts);
    const tracker = trackers.get(fp);
    if (!tracker) { active.push(finding); continue; }

    const entry = tracker.entry;
    const ruleId = extractRuleId(finding) || String(entry.ruleId || '');
    if (isNonSuppressibleRule(ruleId) && !allowSecrets) {
      refuse(tracker, finding, fp, `Non-suppressible secret rule "${ruleId}" cannot be suppressed by default`);
      continue;
    }

    const entryExpiry = entry.expiresAt || manifest.expiresAt;
    if (typeof entryExpiry !== 'string' || !isValidIsoDate(entryExpiry, { allowTime: true })) {
      refuse(tracker, finding, fp, 'Baseline entry is missing a valid ISO-8601 expiresAt timestamp');
      continue;
    }

    const expMs = Date.parse(entryExpiry);
    const createdStr = entry.createdAt || manifest.createdAt;
    if (typeof createdStr === 'string' && isValidIsoDate(createdStr, { allowTime: true }) && expMs - Date.parse(createdStr) > MAX_TTL_DAYS * MS_PER_DAY) {
      refuse(tracker, finding, fp, `Baseline entry TTL exceeds maximum allowed ${MAX_TTL_DAYS} days`);
      continue;
    }

    if (expMs <= nowMs) {
      tracker.matchedCount += 1;
      active.push(finding);
      expiredSuppressions.push({
        finding,
        baselineEntry: entry,
        fingerprint: fp,
        expiredAt: entryExpiry,
        daysOverdue: Math.max(0, Math.ceil((nowMs - expMs) / MS_PER_DAY)),
      });
      continue;
    }

    if (tracker.remainingCount <= 0) { active.push(finding); continue; }
    tracker.remainingCount -= 1;
    tracker.matchedCount += 1;
    suppressed.push({
      finding,
      baselineEntry: entry,
      fingerprint: fp,
      daysRemaining: Math.max(1, Math.ceil((expMs - nowMs) / MS_PER_DAY)),
    });
  }

  const staleEntries = [];
  for (const tracker of trackers.values()) {
    if (tracker.matchedCount === 0) {
      staleEntries.push({
        baselineEntry: tracker.entry,
        fingerprint: tracker.entry.fingerprint,
        reason: 'Baseline entry no longer matches any finding; remove to shrink baseline',
      });
    }
  }

  return buildResult(list.length, {
    active, suppressed, expiredSuppressions, refusedSuppressions, staleEntries,
    signatureVerified, signatureValid, signatureReason, nowMs,
  });
}

/** Atomically load a baseline JSON file without following symlinks (zero TOCTOU). */
function loadBaselineFileSafe(filePath, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, code: 'EINVAL', reason: 'Baseline file path must be a non-empty string' };
  }
  const maxBytes = typeof opts.maxBytes === 'number' && opts.maxBytes > 0 ? opts.maxBytes : MAX_BASELINE_BYTES;
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    const code = err && err.code ? err.code : 'ERR_OPEN';
    const reason = code === 'ELOOP' ? `Symlink baseline file rejected (O_NOFOLLOW): ${filePath}` : `Failed to open baseline file (${code}): ${err.message}`;
    return { ok: false, code, reason };
  }

  let rawText;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, code: 'ENOTFILE', reason: 'Baseline path is not a regular file' };
    if (stat.size > maxBytes) return { ok: false, code: 'EFBIG', reason: `Baseline file exceeds ${maxBytes} byte cap` };
    rawText = fs.readFileSync(fd, 'utf8');
  } catch (err) {
    return { ok: false, code: (err && err.code) || 'ERR_READ', reason: `Failed to read baseline file: ${err.message}` };
  } finally {
    try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
  }

  let parsed;
  try { parsed = JSON.parse(rawText); } catch (err) {
    return { ok: false, code: 'EJSON', reason: `Baseline file is not valid JSON: ${err.message}` };
  }

  const signed = isDsseEnvelope(parsed);
  if (opts.publicKeyPem || opts.requireSignature) {
    const ver = verifyBaselineSignature(parsed, opts.publicKeyPem);
    if (!ver.ok) return { ok: false, code: 'ESIG', reason: ver.reason, signed, verified: false };
    return { ok: true, baseline: parsed, manifest: ver.manifest, signed: true, verified: true, keyId: ver.keyId };
  }
  if (signed) return { ok: true, baseline: parsed, manifest: null, signed: true, verified: false };

  const shapeErr = validateManifestShape(parsed);
  if (shapeErr) return { ok: false, code: 'ESCHEMA', reason: shapeErr };
  return { ok: true, baseline: parsed, manifest: parsed, signed: false, verified: false };
}

module.exports = {
  BASELINE_SCHEMA_VERSION,
  BASELINE_PAYLOAD_TYPE,
  MAX_TTL_DAYS,
  NON_SUPPRESSIBLE_PREFIXES,
  computeFindingFingerprint,
  createBaselineManifest,
  signBaselineManifest,
  verifyBaselineSignature,
  applyBaselineSuppressions,
  loadBaselineFileSafe,
};
