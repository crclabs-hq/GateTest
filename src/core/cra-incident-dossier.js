'use strict';

/**
 * EU CRA Article 14 Incident & Vulnerability Notification Dossier Builder (Regulation (EU) 2024/2847).
 * Offline, zero-egress builder enforcing four-state honesty (`PASSED`/`ADVISORY`/`NOT CHECKED`),
 * O_NOFOLLOW symlink refusal, deterministic SHA-256 digests, and Ed25519 DSSE v1 in-toto v1 signing.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const CRA_ARTICLE14_REGULATION = 'Regulation (EU) 2024/2847 — Article 14';
const CRA_NOTIFICATION_SCHEMA_VERSION = '1.0.0';
const CRA_NOTIFICATION_PREDICATE_TYPE = 'https://gatetest.io/attestations/eu-cra-article14-notification/v1';
const NOTIFICATION_STAGES = Object.freeze(['early-warning-24h', 'vulnerability-notification-72h', 'final-report-14d']);
const STAGE_LABELS = Object.freeze({
  'early-warning-24h': 'Article 14(2)(a) Early Warning (24 Hours)',
  'vulnerability-notification-72h': 'Article 14(2)(b) Vulnerability Notification (72 Hours)',
  'final-report-14d': 'Article 14(2)(c) Final Report (14 Days)',
});
const LEGAL_DISCLAIMER = 'Technical readiness evidence for legal counsel and CSIRT/ENISA review only. '
  + 'This dossier is not legal advice, does not certify regulatory compliance, and does not replace qualified legal counsel.';

const STAGE_SET = new Set(NOTIFICATION_STAGES);
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const trimOrNull = (v) => (isNonEmptyStr(v) ? v.trim() : null);
const isValidSha256 = (v) => typeof v === 'string' && SHA256_HEX_RE.test(v);
const hasTextOrList = (v) => isNonEmptyStr(v) || (Array.isArray(v) && v.some((x) => isNonEmptyStr(x)));
const normalizeList = (v) => (Array.isArray(v) ? v.map((x) => String(x || '').trim()).filter(Boolean) : (isNonEmptyStr(v) ? [v.trim()] : []));
const escapeMdCell = (v) => String(v === null || v === undefined ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const makeCodedError = (message, code) => Object.assign(new Error(message), { code });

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

function assertNotSymlink(targetPath, label) {
  let st;
  try { st = fs.lstatSync(targetPath); } catch (err) { if (err && err.code === 'ENOENT') return null; throw err; }
  if (st.isSymbolicLink()) throw makeCodedError(`Symlink refused by O_NOFOLLOW for ${label}: ${targetPath}`, 'ELOOP');
  return st;
}

/** Read a regular file via O_NOFOLLOW + fstatSync with size cap; refuses symlinks. */
function readFileNoFollow(filePath, label, maxBytes = MAX_ARTIFACT_BYTES) {
  if (!isNonEmptyStr(filePath)) throw makeCodedError(`${label} path must be a non-empty string`, 'EINVAL');
  const resolved = path.resolve(filePath.trim());
  assertNotSymlink(resolved, label);
  let fd;
  try { fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) throw makeCodedError(`Symlink refused by O_NOFOLLOW for ${label}: ${resolved}`, 'ELOOP');
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw makeCodedError(`${label} must be a regular file: ${resolved}`, 'EINVAL');
    if (stat.size > maxBytes) throw makeCodedError(`${label} exceeds size ceiling (${stat.size} > ${maxBytes} bytes)`, 'EFBIG');
    const buf = fs.readFileSync(fd);
    return { path: resolved, fileName: path.basename(resolved), bytes: buf.length, sha256: sha256Hex(buf), buffer: buf };
  } finally { fs.closeSync(fd); }
}

function readJsonNoFollow(filePath, label, maxBytes = MAX_ARTIFACT_BYTES) {
  const file = readFileNoFollow(filePath, label, maxBytes);
  let parsed;
  try { parsed = JSON.parse(file.buffer.toString('utf8')); } catch (err) { throw makeCodedError(`Invalid JSON in ${label}: ${err.message}`, 'EINVAL'); }
  if (!isPlainObject(parsed)) throw makeCodedError(`${label} JSON must be a top-level object`, 'EINVAL');
  return { ...file, value: parsed };
}

const readTextNoFollow = (filePath, label, maxBytes = 64 * 1024) => readFileNoFollow(filePath, label, maxBytes).buffer.toString('utf8');

function computeDeadlines(detectedAtIso) {
  const ms = isNonEmptyStr(detectedAtIso) && ISO_UTC_RE.test(detectedAtIso.trim()) ? Date.parse(detectedAtIso.trim()) : NaN;
  if (!Number.isFinite(ms)) return { valid: false, detectedAtUtc: null, earlyWarning24hUtc: null, vulnerabilityNotification72hUtc: null, finalReport14dUtc: null };
  return {
    valid: true, detectedAtUtc: new Date(ms).toISOString(),
    earlyWarning24hUtc: new Date(ms + 24 * 3600 * 1000).toISOString(),
    vulnerabilityNotification72hUtc: new Date(ms + 72 * 3600 * 1000).toISOString(),
    finalReport14dUtc: new Date(ms + 14 * 24 * 3600 * 1000).toISOString(),
  };
}

function resolveEvidenceArtifacts(raw, opts) {
  const baseDir = isNonEmptyStr(opts.baseDir) ? path.resolve(opts.baseDir) : process.cwd();
  const artifacts = { sbom: null, vex: null, sarif: null };
  for (const [key, candidate] of [['sbom', raw.sbomPath || opts.sbomPath], ['vex', raw.vexPath || opts.vexPath], ['sarif', raw.sarifPath || opts.sarifPath]]) {
    if (!isNonEmptyStr(candidate)) continue;
    const target = path.isAbsolute(candidate.trim()) ? candidate.trim() : path.resolve(baseDir, candidate.trim());
    const info = readFileNoFollow(target, `${key}Path`);
    artifacts[key] = { fileName: info.fileName, bytes: info.bytes, sha256: info.sha256 };
  }
  return artifacts;
}

const computeDossierDigest = (core) => sha256Hex(canonicalJson({
  regulation: core.regulation, schemaVersion: core.schemaVersion, stage: core.stage, generatedAt: core.generatedAt,
  verdict: core.verdict, readinessState: core.readinessState, missingFields: core.missingFields,
  advisoryNotes: core.advisoryNotes, deadlines: core.deadlines, product: core.product,
  incident: core.incident, evidenceArtifacts: core.evidenceArtifacts, disclaimer: core.disclaimer,
}));

function renderCraIncidentMarkdown(dossier) {
  const p = dossier.product || {};
  const inc = dossier.incident || {};
  const dl = dossier.deadlines || {};
  const ev = dossier.evidenceArtifacts || {};
  const rows = [
    ['Regulation', dossier.regulation], ['Notification Stage', STAGE_LABELS[dossier.stage] || dossier.stage || 'INVALID'],
    ['Readiness Verdict', `**${dossier.verdict}** (${dossier.readinessState})`], ['Dossier SHA-256', `\`${dossier.dossierDigestSha256}\``],
    ['Incident Detection (T+0)', dl.detectedAtUtc || 'NOT PROVIDED'], ['Early Warning (T+24h)', dl.earlyWarning24hUtc || 'NOT COMPUTED'],
    ['Vulnerability Notification (T+72h)', dl.vulnerabilityNotification72hUtc || 'NOT COMPUTED'], ['Final Report (T+14d)', dl.finalReport14dUtc || 'NOT COMPUTED'],
  ].map(([k, v]) => `| ${k} | ${escapeMdCell(v)} |`);
  const evRows = [['sbom', 'SBOM'], ['vex', 'VEX'], ['sarif', 'SARIF']].map(([k, lbl]) => (ev[k]
    ? `| ${lbl} | \`${escapeMdCell(ev[k].fileName)}\` | ${ev[k].bytes} | \`${ev[k].sha256}\` |`
    : `| ${lbl} | NOT ATTACHED | 0 | \`NOT PROVIDED\` |`));
  const lines = [
    '# EU CRA Article 14 Notification Readiness Dossier', '', `> **Important Notice:** ${dossier.disclaimer || LEGAL_DISCLAIMER}`, '',
    '## Notification Overview & Statutory Deadlines (UTC)', '', '| Field | Value |', '| --- | --- |', ...rows, '',
    '## Product Identity, Exploitability & Mitigation', '',
    `- **Product:** ${p.name || 'NOT PROVIDED'} @ ${p.version || 'NOT PROVIDED'} (Vendor: ${p.vendor || 'NOT PROVIDED'})`,
    `- **PURL / Contact:** ${p.purl || 'not provided'} / ${p.contactEmail || 'not provided'}`,
    `- **Incident ID:** ${inc.id || 'NOT PROVIDED'} | **Actively Exploited:** ${typeof inc.activelyExploited === 'boolean' ? String(inc.activelyExploited) : 'NOT PROVIDED'}`,
    `- **Summary:** ${inc.summary || 'NOT PROVIDED'}`,
    `- **Affected Versions / CWE / CVSS:** ${inc.affectedVersions.join(', ') || 'not provided'} / ${inc.cweIds.join(', ') || 'not provided'} / ${typeof inc.cvssScore === 'number' ? String(inc.cvssScore) : 'not provided'}`,
    `- **Cross-Border Impact:** ${inc.crossBorderImpact || 'not provided'}`,
    `- **Patch / Mitigation:** ${inc.patchVersion || 'not provided'} — ${inc.mitigationSteps.join('; ') || 'not provided'}`, '',
    '## Attached Evidence Artifact Digests (SHA-256)', '', '| Artifact | File Name | Size (bytes) | SHA-256 Digest |', '| --- | --- | --- | --- |', ...evRows,
  ];
  if (dossier.missingFields.length > 0) lines.push('', '## Missing Required Fields (NOT CHECKED)', ...dossier.missingFields.map((f) => `- \`${f}\``));
  if (dossier.advisoryNotes.length > 0) lines.push('', '## Advisory Readiness Notes', ...dossier.advisoryNotes.map((n) => `- ${n}`));
  lines.push('', `> Offline Attestation Format: DSSE v1 (\`${DSSE_PAYLOAD_TYPE}\`) wrapping \`${IN_TOTO_STATEMENT_TYPE}\` with predicateType \`${CRA_NOTIFICATION_PREDICATE_TYPE}\` (Ed25519).`, '');
  return lines.join('\n');
}

function signDossierDsse(dossier, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: `${dossier.product.name || 'unspecified-product'}@${dossier.product.version || 'unversioned'}`, digest: { sha256: dossier.dossierDigestSha256 } }],
    predicateType: CRA_NOTIFICATION_PREDICATE_TYPE,
    predicate: dossier,
  };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return {
    dsse: { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] },
    signature: { signed: true, algorithm: 'Ed25519', keyId: keyid, predicateType: CRA_NOTIFICATION_PREDICATE_TYPE },
  };
}

/** Build an EU CRA Article 14 notification dossier with four-state honesty and optional Ed25519 DSSE signing. */
function buildCraIncidentDossier(input, opts = {}) {
  const raw = isPlainObject(input) ? input : {};
  const p = isPlainObject(raw.product) ? raw.product : {};
  const inc = isPlainObject(raw.incident) ? raw.incident : {};
  const stage = trimOrNull(raw.stage);
  const stageValid = Boolean(stage && STAGE_SET.has(stage));
  const dl = computeDeadlines(inc.detectedAtIso);
  const evidenceArtifacts = resolveEvidenceArtifacts(raw, opts);

  const missingFields = [];
  if (!stageValid) missingFields.push('stage');
  for (const [k, ok] of [
    ['product.name', isNonEmptyStr(p.name)], ['product.version', isNonEmptyStr(p.version)],
    ['product.vendor', isNonEmptyStr(p.vendor)], ['incident.id', isNonEmptyStr(inc.id)],
    ['incident.detectedAtIso', dl.valid], ['incident.activelyExploited', typeof inc.activelyExploited === 'boolean'],
    ['incident.summary', isNonEmptyStr(inc.summary)],
  ]) if (!ok) missingFields.push(k);
  if (stage === 'vulnerability-notification-72h' || stage === 'final-report-14d') {
    if (!hasTextOrList(inc.affectedVersions)) missingFields.push('incident.affectedVersions');
    if (!hasTextOrList(inc.mitigationSteps)) missingFields.push('incident.mitigationSteps');
  }
  if (stage === 'final-report-14d' && !isNonEmptyStr(inc.patchVersion)) missingFields.push('incident.patchVersion');

  const advisoryNotes = [];
  if (!isNonEmptyStr(inc.crossBorderImpact)) advisoryNotes.push('Optional incident.crossBorderImpact not provided (recommended for CSIRT/ENISA coordination).');
  if (!evidenceArtifacts.sbom && !evidenceArtifacts.vex && !evidenceArtifacts.sarif) {
    advisoryNotes.push('No SBOM, VEX, or SARIF evidence artifacts attached for cryptographic digest binding.');
  }

  const incomplete = missingFields.length > 0;
  const verdict = incomplete ? 'NOT CHECKED' : (advisoryNotes.length > 0 ? 'ADVISORY' : 'PASSED');
  const readinessState = incomplete ? 'INCOMPLETE' : (advisoryNotes.length > 0 ? 'COMPLETE_WITH_ADVISORIES' : 'COMPLETE');
  const exitCode = incomplete ? 2 : 0;
  const cvssScore = typeof inc.cvssScore === 'number' && Number.isFinite(inc.cvssScore) && inc.cvssScore >= 0 && inc.cvssScore <= 10 ? inc.cvssScore : null;

  const core = {
    regulation: CRA_ARTICLE14_REGULATION, schemaVersion: CRA_NOTIFICATION_SCHEMA_VERSION,
    stage: stageValid ? stage : null, generatedAt: trimOrNull(opts.generatedAt) || new Date().toISOString(),
    verdict, readinessState, missingFields, advisoryNotes,
    deadlines: { detectedAtUtc: dl.detectedAtUtc, earlyWarning24hUtc: dl.earlyWarning24hUtc, vulnerabilityNotification72hUtc: dl.vulnerabilityNotification72hUtc, finalReport14dUtc: dl.finalReport14dUtc },
    product: { name: trimOrNull(p.name), version: trimOrNull(p.version), purl: trimOrNull(p.purl), vendor: trimOrNull(p.vendor), contactEmail: trimOrNull(p.contactEmail) },
    incident: {
      id: trimOrNull(inc.id), detectedAtIso: dl.detectedAtUtc,
      activelyExploited: typeof inc.activelyExploited === 'boolean' ? inc.activelyExploited : null,
      summary: trimOrNull(inc.summary), affectedVersions: normalizeList(inc.affectedVersions), cweIds: normalizeList(inc.cweIds),
      cvssScore, mitigationSteps: normalizeList(inc.mitigationSteps), patchVersion: trimOrNull(inc.patchVersion), crossBorderImpact: trimOrNull(inc.crossBorderImpact),
    },
    evidenceArtifacts, disclaimer: LEGAL_DISCLAIMER,
  };
  const dossierDigestSha256 = computeDossierDigest(core);
  const dossier = { ...core, dossierDigestSha256 };
  const markdownBrief = renderCraIncidentMarkdown(dossier);
  const signed = isNonEmptyStr(opts.privateKeyPem)
    ? signDossierDsse(dossier, opts.privateKeyPem)
    : { dsse: null, signature: { signed: false, algorithm: null, keyId: null, predicateType: CRA_NOTIFICATION_PREDICATE_TYPE } };
  return {
    ok: !incomplete, verdict, readinessState, exitCode, missingFields, advisoryNotes,
    deadlines: dossier.deadlines, dossierDigestSha256, dossier, markdownBrief, dsse: signed.dsse, signature: signed.signature,
  };
}

/** Offline fail-closed verification of a signed EU CRA Article 14 Ed25519 DSSE envelope. */
function verifyCraIncidentDossier(dsseEnvelope, publicKeyPem) {
  const fail = (reason, status = 'invalid') => ({ ok: false, verified: false, status, reason });
  if (!isPlainObject(dsseEnvelope)) return fail('Dossier attestation is not a valid DSSE envelope object');
  if (!publicKeyPem) return fail('No trusted Ed25519 public key provided for verification', 'not-checked');
  if (dsseEnvelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${dsseEnvelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(dsseEnvelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or not valid canonical base64');
  if (!Array.isArray(dsseEnvelope.signatures) || dsseEnvelope.signatures.length === 0) return fail('DSSE envelope missing signatures array');

  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid Ed25519 public key: ${err.message}`); }

  const matching = dsseEnvelope.signatures.filter((s) => isPlainObject(s) && safeHexEqual(s.keyid, expectedKeyId));
  if (matching.length === 0) return fail(`No signature matches trusted public key "${expectedKeyId}"`);
  const pae = dssePae(dsseEnvelope.payloadType, payloadBuf);
  let verifiedSig = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pubKey, sigBuf)) { verifiedSig = true; break; } } catch (err) { return fail(`Ed25519 signature verification error: ${err.message}`); }
  }
  if (!verifiedSig) return fail('DSSE Ed25519 cryptographic signature verification failed');

  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Decoded DSSE payload is not valid JSON: ${err.message}`); }
  if (!isPlainObject(statement) || statement._type !== IN_TOTO_STATEMENT_TYPE) return fail('Invalid in-toto Statement v1 _type');
  if (statement.predicateType !== CRA_NOTIFICATION_PREDICATE_TYPE) return fail(`Unexpected predicateType "${statement.predicateType}"`);
  if (!Array.isArray(statement.subject) || statement.subject.length === 0) return fail('in-toto statement missing subject array');
  const dossier = statement.predicate;
  if (!isPlainObject(dossier) || !isValidSha256(dossier.dossierDigestSha256)) return fail('Dossier predicate missing valid dossierDigestSha256');
  if (!safeHexEqual(dossier.dossierDigestSha256, computeDossierDigest(dossier))) return fail('Dossier digest mismatch: payload modified');
  const subjectSha = statement.subject[0] && statement.subject[0].digest && statement.subject[0].digest.sha256;
  if (!safeHexEqual(subjectSha, dossier.dossierDigestSha256)) return fail('in-toto subject digest does not match dossierDigestSha256');
  if (Array.isArray(dossier.missingFields) && dossier.missingFields.length > 0 && dossier.verdict === 'PASSED') {
    return fail('Honesty violation: dossier with missingFields cannot claim PASSED');
  }
  return {
    ok: true, verified: true, status: 'verified',
    reason: `DSSE v1 Ed25519 EU CRA Article 14 dossier verified (keyid=${expectedKeyId}, stage=${dossier.stage}, verdict=${dossier.verdict})`,
    keyId: expectedKeyId, predicateType: statement.predicateType, verdict: dossier.verdict,
    stage: dossier.stage, dossierDigestSha256: dossier.dossierDigestSha256, statement, dossier,
  };
}

function writeFileAtomicNoFollow(realOutDir, destPath, content, label) {
  assertNotSymlink(destPath, label);
  const realParent = fs.realpathSync(path.dirname(destPath));
  const prefix = realOutDir.endsWith(path.sep) ? realOutDir : `${realOutDir}${path.sep}`;
  if (realParent !== realOutDir && !realParent.startsWith(prefix)) throw new Error(`Destination escapes outDir containment for ${label}: ${destPath}`);
  const tmpPath = path.join(realParent, `.cra-notify-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
  try { fs.writeFileSync(fd, Buffer.from(content, 'utf8')); fs.fsyncSync(fd); } catch (err) {
    fs.closeSync(fd);
    try { fs.unlinkSync(tmpPath); } catch (unlinkErr) { throw new Error(`Write failed (${err.message}); cleanup failed (${unlinkErr.message})`); }
    throw err;
  }
  fs.closeSync(fd);
  assertNotSymlink(destPath, label);
  fs.renameSync(tmpPath, destPath);
  return destPath;
}

/** Atomically write dossier JSON, Markdown brief, and optional DSSE envelope to `outDir`, refusing symlinks. */
function writeCraIncidentDossier(result, outDir) {
  if (!isPlainObject(result) || !isPlainObject(result.dossier) || typeof result.markdownBrief !== 'string') throw new TypeError('writeCraIncidentDossier requires a built dossier result object');
  if (!isNonEmptyStr(outDir)) throw new Error('outDir is required');
  const resolvedOut = path.resolve(outDir.trim());
  const existing = assertNotSymlink(resolvedOut, 'outDir');
  if (existing && !existing.isDirectory()) throw new Error(`outDir exists and is not a directory: ${resolvedOut}`);
  if (!existing) fs.mkdirSync(resolvedOut, { recursive: true, mode: 0o755 });
  const verified = assertNotSymlink(resolvedOut, 'outDir');
  if (!verified || !verified.isDirectory()) throw new Error(`outDir is not a regular directory: ${resolvedOut}`);
  const realOutDir = fs.realpathSync(resolvedOut);
  const dossierPath = writeFileAtomicNoFollow(realOutDir, path.join(realOutDir, 'cra-article14-dossier.json'), `${JSON.stringify(result.dossier, null, 2)}\n`, 'cra-article14-dossier.json');
  const briefPath = writeFileAtomicNoFollow(realOutDir, path.join(realOutDir, 'cra-article14-brief.md'), result.markdownBrief, 'cra-article14-brief.md');
  const dssePath = result.dsse ? writeFileAtomicNoFollow(realOutDir, path.join(realOutDir, 'cra-article14-dossier.dsse.json'), `${JSON.stringify(result.dsse, null, 2)}\n`, 'cra-article14-dossier.dsse.json') : null;
  return { outDir: realOutDir, dossierPath, briefPath, dssePath, writtenFiles: dssePath ? [dossierPath, briefPath, dssePath] : [dossierPath, briefPath] };
}

module.exports = {
  CRA_ARTICLE14_REGULATION, CRA_NOTIFICATION_SCHEMA_VERSION, CRA_NOTIFICATION_PREDICATE_TYPE,
  NOTIFICATION_STAGES, LEGAL_DISCLAIMER,
  readFileNoFollow, readJsonNoFollow, readTextNoFollow,
  buildCraIncidentDossier, verifyCraIncidentDossier, writeCraIncidentDossier,
};
