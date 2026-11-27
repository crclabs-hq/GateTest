'use strict';

/**
 * EU Cyber Resilience Act (CRA) Technical Documentation Annex Builder & Offline DSSE Signer.
 * Evaluates Regulation (EU) 2024/2847 Annex I & VII with four-state honesty
 * (`PASSED` / `BLOCKED` / `ADVISORY` / `NOT CHECKED`), computes canonical SHA-256 digests,
 * renders conformity-assessor Markdown, and signs/verifies DSSE v1 in-toto v1 Ed25519 envelopes.
 */

const crypto = require('crypto');
const fs = require('fs');
const { canonicalJson } = require('./report-provenance');
const {
  DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, generateAttestationKeypair, keyIdForPublicKey,
} = require('./merge-attestation');

const CRA_REGULATION = 'Regulation (EU) 2024/2847';
const CRA_ANNEX_SCHEMA_VERSION = '1.0.0';
const CRA_PREDICATE_TYPE = 'https://gatetest.io/attestations/eu-cra-annex/v1';
const VALID_STATUSES = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;

function defineClause(id, annex, title, requiredEvidence, remediation) {
  return Object.freeze({ id, annex, title, requiredEvidence: Object.freeze(requiredEvidence), remediation });
}

const CRA_CLAUSES = Object.freeze([
  defineClause('CRA-ANNEX1-I-1', 'Annex I, Part I(2)(a)', 'Zero known exploitable reachable vulnerabilities at release', ['vex', 'sca'],
    'Remediate reachable exploitable vulnerabilities and attach CycloneDX VEX + SCA reachability evidence.'),
  defineClause('CRA-ANNEX1-I-2', 'Annex I, Part I(2)(b)', 'Secure-by-default configuration & static AST/CFG security gate', ['blockingFindings'],
    'Resolve all blocking static AST/CFG security findings (blockingFindings === 0) and enforce secure defaults.'),
  defineClause('CRA-ANNEX1-I-3', 'Annex I, Part I(2)(e)', 'Cryptographic integrity & Ed25519 provenance attestation', ['attestationsVerified'],
    'Sign release artifacts with Ed25519 DSSE v1 in-toto attestations and verify signatures offline.'),
  defineClause('CRA-ANNEX1-I-4', 'Annex I, Part I(2)(g)', 'Minimal attack surface & zero hardcoded secrets', ['secretFindings'],
    'Rotate and remove all hardcoded credentials so secretFindings === 0 and minimize exposed interfaces.'),
  defineClause('CRA-ANNEX1-II-1', 'Annex I, Part II(1)', 'Machine-readable CycloneDX 1.6 SBOM inventory', ['sbom', 'sbomSha256'],
    'Generate a valid CycloneDX 1.6 JSON SBOM and record its canonical SHA-256 digest.'),
  defineClause('CRA-ANNEX1-II-2', 'Annex I, Part II(5)', 'Coordinated vulnerability disclosure channel', ['securityTxtPresent', 'securityMdPresent'],
    'Publish RFC 9116 /.well-known/security.txt and/or SECURITY.md with coordinated disclosure contacts.'),
  defineClause('CRA-ANNEX1-II-3', 'Annex I, Part II(7)-(8)', 'Deterministic update & diff auditing posture', ['updateDiffAudited'],
    'Audit release diffs deterministically and verify signed update dissemination before release.'),
  defineClause('CRA-ANNEX7-1', 'Annex VII', 'Technical documentation completeness & immutable evidence digests', ['productName', 'productVersion', 'sbomSha256', 'vexSha256'],
    'Supply product metadata, complete all Annex I checks, and bind immutable SHA-256 evidence digests.'),
]);

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const isValidSha256 = (val) => typeof val === 'string' && SHA256_HEX_RE.test(val);
const isPlainObject = (val) => Boolean(val) && typeof val === 'object' && !Array.isArray(val);
const isFiniteNum = (val) => typeof val === 'number' && Number.isFinite(val);
const failVerify = (reason, status = 'invalid') => ({ ok: false, status, reason });

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

/** Read and parse a regular JSON artifact atomically via openSync(O_NOFOLLOW) + fstatSync. */
function readJsonArtifactNoFollow(filePath, opts = {}) {
  const maxBytes = isFiniteNum(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MAX_ARTIFACT_BYTES;
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    return { ok: false, reason: 'Artifact file path must be a non-empty string' };
  }
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: 'Artifact target is not a regular file' };
    if (stat.size > maxBytes) return { ok: false, reason: `Artifact exceeds maximum size (${maxBytes} bytes)` };
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const parsed = JSON.parse(buf.subarray(0, offset).toString('utf8'));
    if (!isPlainObject(parsed)) return { ok: false, reason: 'Artifact JSON must be a top-level object' };
    return { ok: true, value: parsed, sha256: sha256Hex(canonicalJson(parsed)) };
  } catch (err) {
    return { ok: false, reason: err.code === 'ELOOP' ? 'Symlink artifacts are rejected' : `Artifact read failed: ${err.code || err.message}` };
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function parseJsonBlob(input, label) {
  if (input === undefined || input === null) return { present: false, value: null, sha256: null, error: null };
  if (typeof input === 'string') {
    if (input.trim().length === 0) return { present: false, value: null, sha256: null, error: null };
    try {
      const parsed = JSON.parse(input);
      if (!isPlainObject(parsed)) return { present: true, value: null, sha256: null, error: `${label} JSON must be an object` };
      return { present: true, value: parsed, sha256: sha256Hex(canonicalJson(parsed)), error: null };
    } catch (err) {
      return { present: true, value: null, sha256: null, error: `Invalid ${label} JSON: ${err.message}` };
    }
  }
  if (isPlainObject(input)) return { present: true, value: input, sha256: sha256Hex(canonicalJson(input)), error: null };
  return { present: true, value: null, sha256: null, error: `${label} must be a JSON object or JSON string` };
}

function isValidCycloneDx16(sbom) {
  return isPlainObject(sbom) && sbom.bomFormat === 'CycloneDX'
    && typeof sbom.specVersion === 'string' && sbom.specVersion.startsWith('1.6') && Array.isArray(sbom.components);
}

function countReachableExploitableFromVex(vex) {
  if (!isPlainObject(vex) || !Array.isArray(vex.vulnerabilities)) return null;
  let count = 0;
  for (const vuln of vex.vulnerabilities) {
    if (!isPlainObject(vuln)) continue;
    const state = vuln.analysis && typeof vuln.analysis.state === 'string' ? vuln.analysis.state.toLowerCase() : '';
    if (state === 'exploitable' || (vuln.reachable === true && state !== 'not_affected' && state !== 'false_positive' && state !== 'resolved')) count += 1;
  }
  return count;
}

const clauseResult = (def, status, detail, evidenceDigest) => ({
  id: def.id, annex: def.annex, title: def.title, status, detail,
  evidenceDigest: evidenceDigest || null, remediation: status === 'PASSED' ? 'None required.' : def.remediation,
});

function deriveOverallVerdict(clauses) {
  if (clauses.some((c) => c.status === 'BLOCKED')) return 'BLOCKED';
  if (clauses.some((c) => c.status === 'NOT CHECKED')) return 'NOT CHECKED';
  if (clauses.some((c) => c.status === 'ADVISORY')) return 'ADVISORY';
  return 'PASSED';
}

const computeAnnexDigest = (core) => sha256Hex(canonicalJson({
  regulation: core.regulation, schemaVersion: core.schemaVersion, generatedAt: core.generatedAt,
  product: core.product, verdict: core.verdict, counts: core.counts, clauses: core.clauses, evidenceDigests: core.evidenceDigests,
}));

function evaluateClauseI1(ev, vexBlob, scaBlob, vexSha, scaSha) {
  const def = CRA_CLAUSES[0];
  if (vexBlob.error) return clauseResult(def, 'BLOCKED', vexBlob.error, null);
  if (scaBlob.error) return clauseResult(def, 'BLOCKED', scaBlob.error, null);
  const count = isFiniteNum(ev.reachableExploitableCount) ? ev.reachableExploitableCount : countReachableExploitableFromVex(vexBlob.value);
  const digest = vexSha || scaSha || null;
  if (count !== null && count < 0) return clauseResult(def, 'BLOCKED', 'Invalid negative reachableExploitableCount evidence', digest);
  if (count !== null && count > 0) return clauseResult(def, 'BLOCKED', `${count} known exploitable reachable vulnerability(ies) detected at release`, digest);
  const hasVex = Boolean(vexSha || ev.vexChecked === true);
  const hasSca = Boolean(scaSha || ev.scaChecked === true || isFiniteNum(ev.scaFindings));
  if (count === null || !hasVex || !hasSca) {
    const missing = [!hasVex && 'VEX reachability', !hasSca && 'SCA scan', count === null && 'reachableExploitableCount'].filter(Boolean);
    return clauseResult(def, 'NOT CHECKED', `Missing required evidence: ${missing.join(', ')}`, digest);
  }
  if ((isFiniteNum(ev.unassessedVulnCount) && ev.unassessedVulnCount > 0) || (isFiniteNum(ev.vexAdvisoryCount) && ev.vexAdvisoryCount > 0)) {
    return clauseResult(def, 'ADVISORY', 'Zero reachable exploitable CVEs, but unassessed or advisory VEX entries remain', digest);
  }
  return clauseResult(def, 'PASSED', 'Zero known exploitable reachable vulnerabilities verified via VEX + SCA', digest);
}

function evaluateClauseI2(ev, staticSha) {
  const def = CRA_CLAUSES[1];
  if (ev.secureByDefault === false) return clauseResult(def, 'BLOCKED', 'Secure-by-default configuration check failed', staticSha);
  if (!isFiniteNum(ev.blockingFindings)) return clauseResult(def, 'NOT CHECKED', 'Static AST/CFG gate results (blockingFindings) not provided', staticSha);
  if (ev.blockingFindings !== 0) return clauseResult(def, 'BLOCKED', `${ev.blockingFindings} blocking static AST/CFG security finding(s) remain`, staticSha);
  const warnCount = (isFiniteNum(ev.advisoryFindings) ? ev.advisoryFindings : 0) + (isFiniteNum(ev.warningFindings) ? ev.warningFindings : 0);
  if (warnCount > 0) return clauseResult(def, 'ADVISORY', `Zero blocking findings; ${warnCount} advisory hardening warning(s) noted`, staticSha);
  return clauseResult(def, 'PASSED', 'Zero blocking AST/CFG security findings with secure-by-default posture', staticSha);
}

function evaluateClauseI3(ev, attSha) {
  const def = CRA_CLAUSES[2];
  if (isFiniteNum(ev.attestationsFailed) && ev.attestationsFailed > 0) {
    return clauseResult(def, 'BLOCKED', `${ev.attestationsFailed} Ed25519 provenance attestation(s) failed verification`, attSha);
  }
  if (!isFiniteNum(ev.attestationsVerified)) return clauseResult(def, 'NOT CHECKED', 'Ed25519 provenance attestation count not provided', attSha);
  if (ev.attestationsVerified <= 0) return clauseResult(def, 'BLOCKED', 'Zero Ed25519 provenance attestations verified (requires attestationsVerified > 0)', attSha);
  if (isFiniteNum(ev.unsignedArtifactsCount) && ev.unsignedArtifactsCount > 0) {
    return clauseResult(def, 'ADVISORY', `${ev.attestationsVerified} attestation(s) verified, ${ev.unsignedArtifactsCount} auxiliary artifact(s) unsigned`, attSha);
  }
  return clauseResult(def, 'PASSED', `${ev.attestationsVerified} Ed25519 provenance attestation(s) cryptographically verified`, attSha);
}

function evaluateClauseI4(ev, secretSha) {
  const def = CRA_CLAUSES[3];
  if (!isFiniteNum(ev.secretFindings)) return clauseResult(def, 'NOT CHECKED', 'Secret scan evidence (secretFindings) not provided', secretSha);
  if (ev.secretFindings !== 0) return clauseResult(def, 'BLOCKED', `${ev.secretFindings} hardcoded secret finding(s) detected`, secretSha);
  if ((isFiniteNum(ev.attackSurfaceWarnings) && ev.attackSurfaceWarnings > 0) || (isFiniteNum(ev.exposedPortsCount) && ev.exposedPortsCount > 0)) {
    return clauseResult(def, 'ADVISORY', 'Zero hardcoded secrets; optional attack-surface hardening warnings present', secretSha);
  }
  return clauseResult(def, 'PASSED', 'Zero hardcoded secrets detected and attack surface verified', secretSha);
}

function evaluateClauseII1(ev, sbomBlob, sbomSha) {
  const def = CRA_CLAUSES[4];
  if (sbomBlob.error) return clauseResult(def, 'BLOCKED', sbomBlob.error, null);
  if (sbomBlob.present) {
    if (ev.sbomValid === false || !isValidCycloneDx16(sbomBlob.value)) {
      return clauseResult(def, 'BLOCKED', 'Supplied SBOM failed CycloneDX 1.6 schema validation', sbomSha);
    }
    const n = sbomBlob.value.components.length;
    if (n === 0) return clauseResult(def, 'ADVISORY', 'Valid CycloneDX 1.6 SBOM recorded with 0 listed components', sbomSha);
    return clauseResult(def, 'PASSED', `Valid CycloneDX 1.6 SBOM verified (${n} component(s))`, sbomSha);
  }
  if (ev.sbomValid === false) return clauseResult(def, 'BLOCKED', 'SBOM validation explicitly failed (sbomValid === false)', sbomSha);
  if (ev.sbomValid === true && isValidSha256(sbomSha)) return clauseResult(def, 'PASSED', 'CycloneDX 1.6 SBOM validity and SHA-256 digest attested', sbomSha);
  return clauseResult(def, 'NOT CHECKED', 'Machine-readable CycloneDX 1.6 SBOM or SHA-256 digest not provided', sbomSha);
}

function evaluateClauseII2(ev) {
  const def = CRA_CLAUSES[5];
  if (typeof ev.securityTxtPresent !== 'boolean' && typeof ev.securityMdPresent !== 'boolean') {
    return clauseResult(def, 'NOT CHECKED', 'Vulnerability disclosure channel (security.txt / SECURITY.md) not checked', null);
  }
  if (ev.securityTxtPresent !== true && ev.securityMdPresent !== true) {
    return clauseResult(def, 'BLOCKED', 'Neither /.well-known/security.txt nor SECURITY.md disclosure channel is present', null);
  }
  if (ev.securityTxtExpired === true || (ev.requireRfc9116 === true && ev.securityTxtPresent !== true)) {
    return clauseResult(def, 'ADVISORY', 'Disclosure channel present, but RFC 9116 security.txt requires refresh/addition', null);
  }
  const channels = [ev.securityTxtPresent === true && 'security.txt', ev.securityMdPresent === true && 'SECURITY.md'].filter(Boolean);
  return clauseResult(def, 'PASSED', `Coordinated vulnerability disclosure channel verified (${channels.join(', ')})`, null);
}

function evaluateClauseII3(ev, diffSha) {
  const def = CRA_CLAUSES[6];
  if (typeof ev.updateDiffAudited !== 'boolean') return clauseResult(def, 'NOT CHECKED', 'Deterministic update & diff audit posture (updateDiffAudited) not provided', diffSha);
  if (ev.updateDiffAudited === false) return clauseResult(def, 'BLOCKED', 'Deterministic update & diff audit failed or was bypassed', diffSha);
  if (ev.updateChannelSigned === false) return clauseResult(def, 'ADVISORY', 'Update diff audited deterministically, but update channel signature is unverified', diffSha);
  return clauseResult(def, 'PASSED', 'Deterministic update & diff auditing posture verified', diffSha);
}

function evaluateClauseAnnex7(ev, product, annex1Clauses, evidenceDigests) {
  const def = CRA_CLAUSES[7];
  if (ev.documentationValid === false) return clauseResult(def, 'BLOCKED', 'Annex VII technical documentation integrity check failed', null);
  const missing = [!product.name && 'productName', !product.version && 'productVersion', !evidenceDigests.sbomSha256 && 'sbomSha256', !evidenceDigests.vexSha256 && 'vexSha256'].filter(Boolean);
  const unchecked = annex1Clauses.filter((c) => c.status === 'NOT CHECKED').length;
  if (missing.length > 0 || unchecked > 0) {
    const parts = [missing.length > 0 && `missing ${missing.join(', ')}`, unchecked > 0 && `${unchecked} Annex I clause(s) NOT CHECKED`].filter(Boolean);
    return clauseResult(def, 'NOT CHECKED', `Technical documentation incomplete (${parts.join('; ')})`, null);
  }
  const bundleDigest = sha256Hex(canonicalJson({ product, evidenceDigests }));
  if (ev.retentionPolicyDocumented === false) {
    return clauseResult(def, 'ADVISORY', 'Evidence digests complete, but 10-year Annex VII retention policy flag is unset', bundleDigest);
  }
  return clauseResult(def, 'PASSED', 'Annex VII technical documentation and immutable SHA-256 evidence digests complete', bundleDigest);
}

/** Build a deterministic EU CRA Technical Documentation Annex with four-state honesty. */
function buildCraTechnicalAnnex(evidence, opts = {}) {
  const ev = isPlainObject(evidence) ? evidence : {};
  const sbomBlob = parseJsonBlob(ev.sbom, 'SBOM');
  const vexBlob = parseJsonBlob(ev.vex, 'VEX');
  const scaBlob = parseJsonBlob(ev.sca, 'SCA');
  const sbomSha = sbomBlob.sha256 || (isValidSha256(ev.sbomSha256) ? ev.sbomSha256 : null);
  const vexSha = vexBlob.sha256 || (isValidSha256(ev.vexSha256) ? ev.vexSha256 : null);
  const scaSha = scaBlob.sha256 || (isValidSha256(ev.scaSha256) ? ev.scaSha256 : null);
  const evidenceDigests = {
    sbomSha256: sbomSha, vexSha256: vexSha, scaSha256: scaSha,
    staticGateSha256: isValidSha256(ev.staticGateSha256) ? ev.staticGateSha256 : null,
    attestationSha256: isValidSha256(ev.attestationSha256) ? ev.attestationSha256 : null,
    secretScanSha256: isValidSha256(ev.secretScanSha256) ? ev.secretScanSha256 : null,
    updateDiffSha256: isValidSha256(ev.updateDiffSha256) ? ev.updateDiffSha256 : null,
  };
  const product = {
    name: String(opts.productName || ev.productName || '').trim() || null,
    version: String(opts.productVersion || ev.productVersion || '').trim() || null,
    repo: opts.repo || ev.repo ? String(opts.repo || ev.repo).trim() : null,
    commitSha: opts.commitSha || ev.commitSha ? String(opts.commitSha || ev.commitSha).trim() : null,
    releaseTag: opts.releaseTag || ev.releaseTag ? String(opts.releaseTag || ev.releaseTag).trim() : null,
  };
  const annex1 = [
    evaluateClauseI1(ev, vexBlob, scaBlob, vexSha, scaSha),
    evaluateClauseI2(ev, evidenceDigests.staticGateSha256),
    evaluateClauseI3(ev, evidenceDigests.attestationSha256),
    evaluateClauseI4(ev, evidenceDigests.secretScanSha256),
    evaluateClauseII1(ev, sbomBlob, sbomSha),
    evaluateClauseII2(ev),
    evaluateClauseII3(ev, evidenceDigests.updateDiffSha256),
  ];
  const clauses = [...annex1, evaluateClauseAnnex7(ev, product, annex1, evidenceDigests)];
  const verdict = deriveOverallVerdict(clauses);
  const counts = {
    total: clauses.length, passed: clauses.filter((c) => c.status === 'PASSED').length,
    blocked: clauses.filter((c) => c.status === 'BLOCKED').length, advisory: clauses.filter((c) => c.status === 'ADVISORY').length,
    notChecked: clauses.filter((c) => c.status === 'NOT CHECKED').length,
  };
  const generatedAt = typeof opts.generatedAt === 'string' && opts.generatedAt.length > 0 ? opts.generatedAt : new Date().toISOString();
  const core = { regulation: CRA_REGULATION, schemaVersion: CRA_ANNEX_SCHEMA_VERSION, generatedAt, product, verdict, counts, clauses, evidenceDigests };
  return { ...core, digests: { annexSha256: computeAnnexDigest(core), sbomSha256: sbomSha, vexSha256: vexSha, scaSha256: scaSha } };
}

function validateCraAnnexStructure(annex) {
  if (!isPlainObject(annex)) return 'CRA annex must be an object';
  if (!VALID_STATUSES.has(annex.verdict)) return `Invalid CRA annex verdict "${annex.verdict}"`;
  if (!Array.isArray(annex.clauses) || annex.clauses.length !== CRA_CLAUSES.length) return `CRA annex must contain all ${CRA_CLAUSES.length} normative clauses`;
  for (let i = 0; i < CRA_CLAUSES.length; i += 1) {
    const c = annex.clauses[i];
    if (!isPlainObject(c) || c.id !== CRA_CLAUSES[i].id || !VALID_STATUSES.has(c.status)) return `Invalid CRA clause at index ${i}`;
  }
  const recomputed = deriveOverallVerdict(annex.clauses);
  if (annex.verdict !== recomputed) return `Honesty violation: annex claims "${annex.verdict}" but clauses evaluate to "${recomputed}"`;
  if (!isPlainObject(annex.digests) || !isValidSha256(annex.digests.annexSha256)) return 'CRA annex missing valid digests.annexSha256';
  if (!safeHexEqual(annex.digests.annexSha256, computeAnnexDigest(annex))) return 'CRA annex digest mismatch: content modified after build';
  return null;
}

/** Sign a built CRA Technical Annex as a DSSE v1 + in-toto Statement v1 Ed25519 envelope. */
function signCraAnnex(annex, privateKeyPem, opts = {}) {
  const structErr = validateCraAnnexStructure(annex);
  if (structErr) throw new Error(structErr);
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const subjectName = String(opts.subject || (annex.product && annex.product.repo) || (annex.product && annex.product.name ? `${annex.product.name}@${annex.product.version || 'unversioned'}` : 'cra-product'));
  const digest = { sha256: annex.digests.annexSha256 };
  if (annex.product && annex.product.commitSha) digest.gitCommit = annex.product.commitSha;
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: subjectName, digest }], predicateType: CRA_PREDICATE_TYPE, predicate: annex };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] };
}

/** Offline verification of a DSSE v1 + in-toto v1 Ed25519 EU CRA Technical Annex envelope. */
function verifyCraAnnex(envelope, publicKeyPem, expected = {}) {
  if (!isPlainObject(envelope)) return failVerify('CRA attestation is not a valid DSSE envelope object');
  if (!publicKeyPem) return failVerify('No trusted Ed25519 public key provided for offline verification', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return failVerify(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return failVerify('DSSE payload is missing or not canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return failVerify('DSSE envelope missing signatures array');

  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return failVerify(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) {
    return failVerify(`Invalid Ed25519 public key: ${err.message}`);
  }

  const matching = envelope.signatures.filter((s) => isPlainObject(s) && safeHexEqual(s.keyid, expectedKeyId));
  if (matching.length === 0) return failVerify(`No signature matches trusted public key "${expectedKeyId}"`);
  const pae = dssePae(envelope.payloadType, payloadBuf);
  let verifiedSig = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try {
      if (crypto.verify(null, pae, pubKey, sigBuf)) { verifiedSig = true; break; }
    } catch (err) {
      return failVerify(`Signature verification error: ${err.message}`);
    }
  }
  if (!verifiedSig) return failVerify('DSSE Ed25519 signature verification failed');

  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return failVerify(`Decoded DSSE payload is not valid JSON: ${err.message}`); }
  if (!isPlainObject(statement) || statement._type !== IN_TOTO_STATEMENT_TYPE) return failVerify('Invalid in-toto Statement v1 _type');
  if (statement.predicateType !== CRA_PREDICATE_TYPE) return failVerify(`Unexpected predicateType "${statement.predicateType}"; expected "${CRA_PREDICATE_TYPE}"`);
  if (!Array.isArray(statement.subject) || statement.subject.length === 0) return failVerify('in-toto statement missing subject array');
  const structErr = validateCraAnnexStructure(statement.predicate);
  if (structErr) return failVerify(structErr);

  const annex = statement.predicate;
  if (expected.requireVerdict && annex.verdict !== expected.requireVerdict) return failVerify(`Verdict mismatch: required "${expected.requireVerdict}", got "${annex.verdict}"`);
  if (expected.sbomSha256 && !safeHexEqual(annex.digests.sbomSha256, expected.sbomSha256)) return failVerify('SBOM SHA-256 digest mismatch against expected value');
  return {
    ok: true, status: 'verified',
    reason: `DSSE v1 Ed25519 EU CRA Annex verified (keyid=${expectedKeyId}, verdict=${annex.verdict})`,
    keyId: expectedKeyId, keyid: expectedKeyId, verdict: annex.verdict,
    predicateType: statement.predicateType, statement, annex,
  };
}

const escapeMdCell = (val) => String(val === undefined || val === null ? '' : val).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const shortDigest = (hex) => (isValidSha256(hex) ? `\`sha256:${hex.slice(0, 16)}...\`` : '`NOT PROVIDED`');

/** Render an executive + conformity-assessor Markdown report for an EU CRA Technical Annex. */
function renderCraAnnexMarkdown(annex) {
  if (!isPlainObject(annex) || !Array.isArray(annex.clauses)) throw new TypeError('renderCraAnnexMarkdown requires a built CRA technical annex object');
  const p = annex.product || {};
  const c = annex.counts || {};
  const d = annex.digests || {};
  const lines = [
    '# EU Cyber Resilience Act (CRA) Technical Documentation Annex', '', '## Executive Conformity Summary', '',
    '| Field | Value |', '| --- | --- |',
    `| Regulation | ${escapeMdCell(annex.regulation || CRA_REGULATION)} |`,
    `| Overall Verdict | **${escapeMdCell(annex.verdict)}** |`,
    `| Product | ${escapeMdCell(p.name || 'NOT PROVIDED')} |`,
    `| Version | ${escapeMdCell(p.version || 'NOT PROVIDED')} |`,
    `| Repository / Commit | ${escapeMdCell(p.repo || 'n/a')} @ ${escapeMdCell(p.commitSha || 'n/a')} |`,
    `| Clause Summary | PASSED: ${c.passed || 0} / BLOCKED: ${c.blocked || 0} / ADVISORY: ${c.advisory || 0} / NOT CHECKED: ${c.notChecked || 0} |`,
    `| Annex Digest | ${shortDigest(d.annexSha256)} |`,
    `| CycloneDX 1.6 SBOM Digest | ${shortDigest(d.sbomSha256)} |`,
    `| VEX Reachability Digest | ${shortDigest(d.vexSha256)} |`,
    '', '## Normative Clause Assessment Matrix', '',
    '| Clause ID | Annex Reference | Requirement | Status | Evidence Digest | Assessment & Remediation |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const clause of annex.clauses) {
    const notes = clause.status === 'PASSED' ? clause.detail : `${clause.detail} — Remediation: ${clause.remediation}`;
    lines.push(`| \`${escapeMdCell(clause.id)}\` | ${escapeMdCell(clause.annex)} | ${escapeMdCell(clause.title)} | **${escapeMdCell(clause.status)}** | ${shortDigest(clause.evidenceDigest)} | ${escapeMdCell(notes)} |`);
  }
  lines.push('', '> Offline Attestation Standard: DSSE v1 (`application/vnd.in-toto+json`) wrapping `https://in-toto.io/Statement/v1` with `predicateType: https://gatetest.io/attestations/eu-cra-annex/v1` (Ed25519).', '');
  return lines.join('\n');
}

module.exports = {
  CRA_REGULATION, CRA_ANNEX_SCHEMA_VERSION, CRA_PREDICATE_TYPE, CRA_CLAUSES,
  readJsonArtifactNoFollow, buildCraTechnicalAnnex, signCraAnnex, verifyCraAnnex,
  renderCraAnnexMarkdown, generateAttestationKeypair,
};
