'use strict';

/**
 * Sovereign Cryptographic Merge Attestations (Ed25519).
 *
 * Turns GateTest's three-state verdict (PASSED / BLOCKED / NOT_CHECKED),
 * untrusted-PR suppression refusal (`trust-context.js`), policy hashes, and
 * canonical findings digest into an offline-verifiable asymmetric Ed25519
 * receipt. Auditors and admission controllers verify merge receipts using ONLY
 * the public key — never needing access to the signing private key.
 *
 * Reuses `canonicalJson`, `sha256`, and `buildProvenance` from
 * `src/core/report-provenance.js` as the single source of truth.
 */

const crypto = require('crypto');
const { canonicalJson, buildProvenance } = require('./report-provenance');

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

const ATTESTATION_SCHEMA = 'https://gatetest.io/attestations/merge-receipt/v1';

/**
 * Generate an Ed25519 keypair in PEM format with a deterministic 12-hex keyId.
 * @returns {{ keyId: string, publicKeyPem: string, privateKeyPem: string }}
 */
function generateAttestationKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    keyId: keyIdForPublicKey(publicKey),
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
  };
}

/** Deterministic 12-hex identifier derived from SPKI DER public key bytes. */
function keyIdForPublicKey(publicKeyPem) {
  const keyObj = crypto.createPublicKey(publicKeyPem);
  const der = keyObj.export({ type: 'spki', format: 'der' });
  return sha256(der).slice(0, 12);
}

/**
 * Derive strict three-state merge verdict from a runner summary.
 * Never upgrades a partial, report-only, interrupted, or budget-limited scan
 * into `PASSED`.
 */
function deriveAttestationVerdict(summary) {
  if (!summary || typeof summary !== 'object') return 'NOT_CHECKED';
  if (summary.nothingChecked === true || summary.interrupted || summary.budgetLimited === true) {
    return 'NOT_CHECKED';
  }
  if (summary.reportOnly === true) return 'NOT_CHECKED';
  const raw = String(summary.gateStatus || '').toUpperCase();
  if (raw === 'NOT_CHECKED' || raw === 'NOT CHECKED' || raw === 'INCOMPLETE') return 'NOT_CHECKED';
  if (raw === 'BLOCKED' || raw === 'FAILED' || raw === 'FAIL') return 'BLOCKED';
  if (summary.passed === false || (typeof summary.blockingFailures === 'number' && summary.blockingFailures > 0)) {
    return 'BLOCKED';
  }
  if (raw === 'PASSED' || raw === 'PASS' || summary.passed === true) return 'PASSED';
  return 'NOT_CHECKED';
}

/**
 * Count blocking vs warning vs suppressed failing checks across runner results.
 */
function summarizeFindingCounts(results) {
  let total = 0;
  let blocking = 0;
  let warnings = 0;
  let suppressed = 0;
  for (const mod of results || []) {
    for (const c of (mod && mod.checks) || []) {
      if (!c || c.passed) continue;
      total += 1;
      if (c.suppressed) {
        suppressed += 1;
        continue;
      }
      if (c.severity === 'error' || c.severity === 'critical') blocking += 1;
      else if (c.severity === 'warning') warnings += 1;
    }
  }
  return { total, blocking, warnings, suppressed };
}

/**
 * Build an unsigned canonical Merge Attestation statement for a commit/PR scan.
 * @param {object} summary Runner summary object
 * @param {{
 *   projectRoot?: string,
 *   repo?: string,
 *   commitSha?: string,
 *   branch?: string,
 *   prNumber?: number|string|null,
 *   airgap?: boolean,
 *   sbom?: object|null,
 *   aibom?: object|null,
 *   issuedAt?: string,
 *   env?: NodeJS.ProcessEnv,
 * }} [opts]
 */
function buildMergeAttestation(summary, opts = {}) {
  const provenance = buildProvenance(summary || {}, {
    projectRoot: opts.projectRoot,
    env: opts.env,
  });
  const counts = summarizeFindingCounts((summary && summary.results) || []);
  const verdict = deriveAttestationVerdict(summary);
  const trustMode = (summary && summary.trust && summary.trust.mode) || 'trusted';

  const bom = {};
  if (opts.sbom && typeof opts.sbom === 'object') {
    bom.sbomSha256 = sha256(canonicalJson(opts.sbom));
    bom.sbomComponents = Array.isArray(opts.sbom.components) ? opts.sbom.components.length : 0;
  }
  if (opts.aibom && typeof opts.aibom === 'object') {
    bom.aibomSha256 = sha256(canonicalJson(opts.aibom));
    bom.aibomComponents = Array.isArray(opts.aibom.components) ? opts.aibom.components.length : 0;
  }

  return {
    schema: ATTESTATION_SCHEMA,
    issuedAt: opts.issuedAt || new Date().toISOString(),
    subject: {
      repo: opts.repo || null,
      commitSha: opts.commitSha || null,
      branch: opts.branch || null,
      prNumber: opts.prNumber !== undefined ? opts.prNumber : null,
    },
    verdict,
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
    findings: {
      total: counts.total,
      blocking: counts.blocking,
      warnings: counts.warnings,
      sha256: provenance.findings.sha256,
    },
    policy: {
      configSha256: provenance.policy.configFile ? provenance.policy.configFile.sha256 : null,
      ignoreSha256: provenance.policy.ignoreFile ? provenance.policy.ignoreFile.sha256 : null,
      standingEnforced: Boolean(summary && summary.standing && summary.standing.enforced),
      airgap: opts.airgap === true,
    },
    engine: provenance.engine,
    bom: Object.keys(bom).length > 0 ? bom : null,
  };
}

/**
 * Cryptographically sign a Merge Attestation using an Ed25519 private key.
 * @param {object} attestation
 * @param {string|Buffer} privateKeyPem
 * @returns {{ attestation: object, signature: { algorithm: string, keyId: string, canonicalSha256: string, value: string } }}
 */
function signMergeAttestation(attestation, privateKeyPem) {
  if (!attestation || typeof attestation !== 'object') {
    throw new TypeError('attestation must be an object');
  }
  if (!privateKeyPem) {
    throw new TypeError('Ed25519 private key PEM is required');
  }
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Unsupported attestation key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  }
  const pubPem = crypto.createPublicKey(privKey).export({ type: 'spki', format: 'pem' });
  const canonical = canonicalJson(attestation);
  const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), privKey).toString('base64');
  return {
    attestation,
    signature: {
      algorithm: 'Ed25519',
      keyId: keyIdForPublicKey(pubPem),
      canonicalSha256: sha256(canonical),
      value: sig,
    },
  };
}

/**
 * Offline verification of a signed Merge Attestation using ONLY the public key.
 * Optionally enforces subject binding (`commitSha`, `repo`, `requireVerdict`).
 *
 * @param {object} receipt Signed receipt `{ attestation, signature }`
 * @param {string|Buffer} publicKeyPem Trusted Ed25519 public key PEM
 * @param {{ commitSha?: string, repo?: string, requireVerdict?: string }} [expected]
 * @returns {{ ok: boolean, status: 'verified'|'invalid'|'not-checked', reason: string, keyId?: string, verdict?: string }}
 */
function verifyMergeAttestation(receipt, publicKeyPem, expected = {}) {
  if (!receipt || typeof receipt !== 'object' || !receipt.attestation || !receipt.signature) {
    return { ok: false, status: 'invalid', reason: 'Receipt missing attestation or signature envelope' };
  }
  if (!publicKeyPem) {
    return { ok: false, status: 'not-checked', reason: 'No trusted Ed25519 public key provided for verification' };
  }
  const { attestation, signature } = receipt;
  if (attestation.schema !== ATTESTATION_SCHEMA) {
    return { ok: false, status: 'invalid', reason: `Unknown attestation schema "${attestation.schema}"` };
  }
  if (signature.algorithm !== 'Ed25519' || typeof signature.value !== 'string') {
    return { ok: false, status: 'invalid', reason: `Unsupported signature algorithm "${signature.algorithm}"` };
  }

  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') {
      return { ok: false, status: 'invalid', reason: `Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"` };
    }
    expectedKeyId = keyIdForPublicKey(publicKeyPem);
  } catch (err) {
    return { ok: false, status: 'invalid', reason: `Invalid public key PEM: ${err.message}` };
  }

  const canonical = canonicalJson(attestation);
  const actualSha = sha256(canonical);
  if (signature.canonicalSha256 && signature.canonicalSha256 !== actualSha) {
    return { ok: false, status: 'invalid', reason: 'Attestation payload digest mismatch — receipt tampered after signing' };
  }

  let sigOk = false;
  try {
    sigOk = crypto.verify(null, Buffer.from(canonical, 'utf8'), pubKey, Buffer.from(signature.value, 'base64'));
  } catch (err) {
    return { ok: false, status: 'invalid', reason: `Ed25519 signature verification error: ${err.message}` };
  }
  if (!sigOk) {
    return { ok: false, status: 'invalid', reason: 'Ed25519 cryptographic signature verification failed' };
  }
  if (signature.keyId && signature.keyId !== expectedKeyId) {
    return { ok: false, status: 'invalid', reason: `Receipt keyId "${signature.keyId}" does not match trusted public key "${expectedKeyId}"` };
  }

  if (expected.commitSha && (!attestation.subject || attestation.subject.commitSha !== expected.commitSha)) {
    return {
      ok: false,
      status: 'invalid',
      reason: `Commit SHA mismatch: expected "${expected.commitSha}", receipt binds "${attestation.subject && attestation.subject.commitSha}"`,
    };
  }
  if (expected.repo && (!attestation.subject || attestation.subject.repo !== expected.repo)) {
    return {
      ok: false,
      status: 'invalid',
      reason: `Repository mismatch: expected "${expected.repo}", receipt binds "${attestation.subject && attestation.subject.repo}"`,
    };
  }
  if (expected.requireVerdict && attestation.verdict !== expected.requireVerdict) {
    return {
      ok: false,
      status: 'invalid',
      reason: `Verdict mismatch: required "${expected.requireVerdict}", receipt attests "${attestation.verdict}"`,
    };
  }

  return {
    ok: true,
    status: 'verified',
    reason: `Ed25519 merge attestation verified (keyId=${expectedKeyId}, verdict=${attestation.verdict})`,
    keyId: expectedKeyId,
    verdict: attestation.verdict,
  };
}

module.exports = {
  ATTESTATION_SCHEMA,
  generateAttestationKeypair,
  keyIdForPublicKey,
  deriveAttestationVerdict,
  buildMergeAttestation,
  signMergeAttestation,
  verifyMergeAttestation,
};
