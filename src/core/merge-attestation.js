'use strict';

/**
 * Sovereign Cryptographic Merge Attestations (DSSE v1 + in-toto Statement v1, Ed25519).
 *
 * Emits an offline-verifiable asymmetric Ed25519 DSSE v1 envelope wrapping an
 * in-toto Statement v1. Auditors verify merge receipts using ONLY the public key.
 * Reuses `canonicalJson` and `buildProvenance` from `src/core/report-provenance.js`.
 */

const crypto = require('crypto');
const path = require('path');
const { canonicalJson, buildProvenance } = require('./report-provenance');

const DSSE_PAYLOAD_TYPE = 'application/vnd.in-toto+json';
const IN_TOTO_STATEMENT_TYPE = 'https://in-toto.io/Statement/v1';
const PREDICATE_TYPE = 'https://gatetest.io/attestation/merge-verdict/v1';
const ATTESTATION_SCHEMA = PREDICATE_TYPE;
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT_CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) {
    return null;
  }
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function toPublicKeyObject(publicKeyPemOrObj) {
  if (publicKeyPemOrObj && typeof publicKeyPemOrObj === 'object' && publicKeyPemOrObj.type === 'public') {
    return publicKeyPemOrObj;
  }
  return crypto.createPublicKey(publicKeyPemOrObj);
}

/**
 * Official DSSE v1 Pre-Authentication Encoding (PAE):
 * `DSSEv1 ${ptBuf.length} ${payloadType} ${bodyBuf.length} ${bodyBuf}`
 */
function dssePae(payloadType, payloadBuf) {
  if (typeof payloadType !== 'string' || payloadType.length === 0) {
    throw new TypeError('DSSE payloadType must be a non-empty string');
  }
  const ptBuf = Buffer.from(payloadType, 'utf8');
  const bodyBuf = Buffer.isBuffer(payloadBuf)
    ? payloadBuf
    : (payloadBuf instanceof Uint8Array ? Buffer.from(payloadBuf) : Buffer.from(String(payloadBuf), 'utf8'));
  return Buffer.concat([
    Buffer.from(`DSSEv1 ${ptBuf.length} `, 'ascii'),
    ptBuf,
    Buffer.from(` ${bodyBuf.length} `, 'ascii'),
    bodyBuf,
  ]);
}

/** Deterministic SHA-256 hex fingerprint of SPKI DER public key bytes. */
function keyIdForPublicKey(publicKeyPemOrObj) {
  const der = toPublicKeyObject(publicKeyPemOrObj).export({ type: 'spki', format: 'der' });
  return sha256(der);
}

/** Generate an Ed25519 keypair in PEM format with a SHA-256 SPKI fingerprint keyId. */
function generateAttestationKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { keyId: keyIdForPublicKey(publicKey), publicKeyPem: publicKey, privateKeyPem: privateKey };
}

/**
 * Derive the strict four-state merge verdict from a runner summary.
 * Never upgrades reportOnly, budgetLimited, interrupted, or nothingChecked to PASSED.
 */
function deriveAttestationVerdict(summary) {
  if (!summary || typeof summary !== 'object') return 'NOT_CHECKED';
  if (summary.nothingChecked === true || summary.interrupted || summary.budgetLimited === true || summary.reportOnly === true) {
    return 'NOT_CHECKED';
  }
  const raw = String(summary.gateStatus || '').toUpperCase();
  if (raw === 'NOT_CHECKED' || raw === 'NOT CHECKED' || raw === 'INCOMPLETE') return 'NOT_CHECKED';
  if (raw === 'BLOCKED' || raw === 'FAILED' || raw === 'FAIL') return 'BLOCKED';
  // Findings that do not block: never BLOCKED (passed:false is not a blocking failure here) and never PASSED.
  if (raw === 'ADVISORY' && !(typeof summary.blockingFailures === 'number' && summary.blockingFailures > 0)) return 'ADVISORY';
  if (summary.passed === false || (typeof summary.blockingFailures === 'number' && summary.blockingFailures > 0)) {
    return 'BLOCKED';
  }
  if (raw === 'PASSED' || raw === 'PASS' || summary.passed === true) return 'PASSED';
  return 'NOT_CHECKED';
}

function summarizeFindingCounts(results) {
  let total = 0;
  let blocking = 0;
  let warnings = 0;
  let suppressed = 0;
  for (const mod of results || []) {
    for (const c of (mod && mod.checks) || []) {
      if (!c || c.passed) continue;
      total += 1;
      if (c.suppressed) { suppressed += 1; continue; }
      if (c.severity === 'error' || c.severity === 'critical') blocking += 1;
      else if (c.severity === 'warning') warnings += 1;
    }
  }
  return { total, blocking, warnings, suppressed };
}

function hasDisqualifyingHonestyFlag(honesty) {
  if (!honesty || typeof honesty !== 'object') return false;
  return Boolean(
    honesty.reportOnly === true || honesty.budgetLimited === true
    || honesty.interrupted || honesty.nothingChecked === true
  );
}

/** Build an unsigned in-toto Statement v1 for a GateTest merge verification run. */
function buildMergeAttestation(summary, opts = {}) {
  const provenance = buildProvenance(summary || {}, { projectRoot: opts.projectRoot, env: opts.env });
  const counts = summarizeFindingCounts((summary && summary.results) || []);
  const verdict = deriveAttestationVerdict(summary);
  const trustMode = (summary && summary.trust && summary.trust.mode) || 'trusted';
  const timestamp = opts.issuedAt || new Date().toISOString();

  const bomDigests = {};
  if (opts.sbom && typeof opts.sbom === 'object') {
    bomDigests.sbomSha256 = sha256(canonicalJson(opts.sbom));
    bomDigests.sbomComponents = Array.isArray(opts.sbom.components) ? opts.sbom.components.length : 0;
  }
  if (opts.aibom && typeof opts.aibom === 'object') {
    bomDigests.aibomSha256 = sha256(canonicalJson(opts.aibom));
    bomDigests.aibomComponents = Array.isArray(opts.aibom.components) ? opts.aibom.components.length : 0;
  }

  const policy = {
    configSha256: provenance.policy.configFile ? provenance.policy.configFile.sha256 : null,
    ignoreSha256: provenance.policy.ignoreFile ? provenance.policy.ignoreFile.sha256 : null,
    standingEnforced: Boolean(summary && summary.standing && summary.standing.enforced),
    airgap: opts.airgap === true,
  };
  const subjectName = opts.repo
    ? String(opts.repo)
    : (opts.projectRoot ? path.basename(path.resolve(opts.projectRoot)) : 'unknown');
  const subjectDigest = opts.commitSha
    ? { gitCommit: String(opts.commitSha) }
    : { sha256: provenance.findings.sha256 };

  return {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: subjectName, digest: subjectDigest }],
    predicateType: PREDICATE_TYPE,
    predicate: {
      timestamp,
      verdict,
      honesty: {
        reportOnly: Boolean(summary && summary.reportOnly === true),
        budgetLimited: Boolean(summary && summary.budgetLimited === true),
        interrupted: Boolean(summary && summary.interrupted),
        nothingChecked: Boolean(summary && summary.nothingChecked === true),
      },
      context: {
        repo: opts.repo || null,
        commitSha: opts.commitSha || null,
        branch: opts.branch || null,
        prNumber: opts.prNumber !== undefined ? opts.prNumber : null,
      },
      trustContext: {
        mode: trustMode,
        untrustedSuppressionRefused: trustMode === 'untrusted',
        suppressedFindings: counts.suppressed,
      },
      coverage: {
        modulesRan: provenance.modules.ran.length,
        modulesSkipped: provenance.modules.skipped.length,
        modulesDeferred: provenance.modules.deferred.length,
        notCheckedFiles: provenance.notChecked.length,
      },
      findingsDigest: provenance.findings.sha256,
      findings: {
        total: counts.total,
        blocking: counts.blocking,
        warnings: counts.warnings,
        sha256: provenance.findings.sha256,
      },
      policyHash: sha256(canonicalJson(policy)),
      policy,
      bomDigests: Object.keys(bomDigests).length > 0 ? bomDigests : null,
      engine: provenance.engine,
    },
  };
}

function validateInTotoStatement(statement) {
  if (!statement || typeof statement !== 'object' || Array.isArray(statement)) {
    return 'Decoded DSSE payload is not a JSON object';
  }
  if (statement._type !== IN_TOTO_STATEMENT_TYPE) {
    return `Invalid in-toto statement _type "${statement._type}"; expected "${IN_TOTO_STATEMENT_TYPE}"`;
  }
  if (statement.predicateType !== PREDICATE_TYPE) {
    return `Unsupported predicateType "${statement.predicateType}"; expected "${PREDICATE_TYPE}"`;
  }
  if (!Array.isArray(statement.subject) || statement.subject.length === 0) {
    return 'in-toto statement missing non-empty subject array';
  }
  for (const s of statement.subject) {
    if (!s || typeof s !== 'object' || typeof s.name !== 'string' || s.name.length === 0) {
      return 'in-toto subject entry missing valid name';
    }
    if (!s.digest || typeof s.digest !== 'object' || Array.isArray(s.digest) || Object.keys(s.digest).length === 0) {
      return 'in-toto subject entry missing non-empty digest map';
    }
  }
  const pred = statement.predicate;
  if (!pred || typeof pred !== 'object' || Array.isArray(pred)) {
    return 'in-toto statement missing predicate object';
  }
  if (!VALID_VERDICTS.has(pred.verdict)) return `Invalid attestation verdict "${pred.verdict}"`;
  if (pred.verdict === 'PASSED' && hasDisqualifyingHonestyFlag(pred.honesty)) {
    return 'Honesty violation: reportOnly, budgetLimited, interrupted, or nothingChecked scan cannot attest PASSED';
  }
  return null;
}

/**
 * Create a signed DSSE v1 envelope wrapping an in-toto Statement v1 using Ed25519.
 * Accepts either a pre-built in-toto Statement v1 or a runner summary plus `opts`.
 */
function createMergeAttestation(statementOrSummary, privateKeyPem, opts = {}) {
  if (!statementOrSummary || typeof statementOrSummary !== 'object') {
    throw new TypeError('statement or summary must be an object');
  }
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Unsupported attestation key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  }

  const statement = '_type' in statementOrSummary
    ? statementOrSummary
    : buildMergeAttestation(statementOrSummary, opts);
  const statementErr = validateInTotoStatement(statement);
  if (statementErr) throw new Error(statementErr);

  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const pae = dssePae(DSSE_PAYLOAD_TYPE, payloadBuf);
  const sig = crypto.sign(null, pae, privKey).toString('base64');

  return {
    payloadType: DSSE_PAYLOAD_TYPE,
    payload: payloadBuf.toString('base64'),
    signatures: [{ keyid, sig }],
  };
}

function checkExpectedBindings(statement, expected) {
  const subjects = statement.subject;
  if (expected.repo && expected.commitSha) {
    const bound = subjects.some((s) => s.name === expected.repo && s.digest && s.digest.gitCommit === expected.commitSha);
    if (!bound) {
      const repoOk = subjects.some((s) => s.name === expected.repo);
      return repoOk
        ? `Commit SHA mismatch: expected "${expected.commitSha}" for "${expected.repo}"`
        : `Repository mismatch: expected "${expected.repo}", receipt binds "${subjects.map((s) => s.name).join(', ')}"`;
    }
  } else {
    if (expected.commitSha && !subjects.some((s) => s.digest && s.digest.gitCommit === expected.commitSha)) {
      return `Commit SHA mismatch: expected "${expected.commitSha}", receipt binds "${subjects.map((s) => s.digest.gitCommit).join(', ')}"`;
    }
    if (expected.repo && !subjects.some((s) => s.name === expected.repo)) {
      return `Repository mismatch: expected "${expected.repo}", receipt binds "${subjects.map((s) => s.name).join(', ')}"`;
    }
  }
  const verdict = statement.predicate.verdict;
  if (expected.requireVerdict && verdict !== expected.requireVerdict) {
    return `Verdict mismatch: required "${expected.requireVerdict}", receipt attests "${verdict}"`;
  }
  return null;
}

/**
 * Offline verification of a DSSE v1 + in-toto Statement v1 Ed25519 attestation
 * using ONLY the trusted public key.
 */
function verifyMergeAttestation(envelope, publicKeyPem, expected = {}) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, status: 'invalid', reason: 'Attestation is not a valid DSSE envelope object' };
  }
  if (!publicKeyPem) {
    return { ok: false, status: 'not-checked', reason: 'No trusted Ed25519 public key provided for verification' };
  }
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) {
    return { ok: false, status: 'invalid', reason: `Unsupported DSSE payloadType "${envelope.payloadType}"` };
  }
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) {
    return { ok: false, status: 'invalid', reason: 'DSSE envelope payload is missing or not valid canonical base64' };
  }
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) {
    return { ok: false, status: 'invalid', reason: 'DSSE envelope missing signatures array' };
  }

  let pubKey;
  let expectedKeyId;
  try {
    pubKey = toPublicKeyObject(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') {
      return { ok: false, status: 'invalid', reason: `Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"` };
    }
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) {
    return { ok: false, status: 'invalid', reason: `Invalid public key PEM: ${err.message}` };
  }

  const matching = envelope.signatures.filter(
    (entry) => entry && typeof entry === 'object' && safeHexEqual(entry.keyid, expectedKeyId)
  );
  if (matching.length === 0) {
    return {
      ok: false,
      status: 'invalid',
      reason: `DSSE signature keyid mismatch: no signature entry matches trusted public key "${expectedKeyId}"`,
    };
  }

  const pae = dssePae(envelope.payloadType, payloadBuf);
  let verifiedSig = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try {
      if (crypto.verify(null, pae, pubKey, sigBuf)) { verifiedSig = true; break; }
    } catch (err) {
      return { ok: false, status: 'invalid', reason: `Ed25519 signature verification error: ${err.message}` };
    }
  }
  if (!verifiedSig) {
    return { ok: false, status: 'invalid', reason: 'DSSE Ed25519 cryptographic signature verification failed' };
  }

  let statement;
  try {
    statement = JSON.parse(payloadBuf.toString('utf8'));
  } catch (err) {
    return { ok: false, status: 'invalid', reason: `Decoded DSSE payload is not valid JSON: ${err.message}` };
  }
  const statementErr = validateInTotoStatement(statement);
  if (statementErr) return { ok: false, status: 'invalid', reason: statementErr };

  const bindingErr = checkExpectedBindings(statement, expected);
  if (bindingErr) return { ok: false, status: 'invalid', reason: bindingErr };

  const verdict = statement.predicate.verdict;
  return {
    ok: true,
    status: 'verified',
    reason: `DSSE v1 Ed25519 merge attestation verified (keyid=${expectedKeyId}, verdict=${verdict})`,
    keyId: expectedKeyId,
    keyid: expectedKeyId,
    verdict,
    statement,
  };
}

module.exports = {
  ATTESTATION_SCHEMA,
  DSSE_PAYLOAD_TYPE,
  IN_TOTO_STATEMENT_TYPE,
  PREDICATE_TYPE,
  dssePae,
  generateAttestationKeypair,
  keyIdForPublicKey,
  deriveAttestationVerdict,
  buildMergeAttestation,
  createMergeAttestation,
  signMergeAttestation: createMergeAttestation,
  verifyMergeAttestation,
};
