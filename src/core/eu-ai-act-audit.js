'use strict';

/**
 * Offline Zero-Egress EU AI Act (Regulation 2024/1689) Art. 9-15 High-Risk AI Auditor.
 * Deterministic SHA-256 digests, O_NOFOLLOW/lstat containment, four-state honesty,
 * structured articlesMatrix[], SARIF 2.1.0, Markdown, and Ed25519 DSSE v1 / in-toto v1.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { isExcludedDir } = require('./walk-excludes');
const PKG_VERSION = require('../../package.json').version;

const EU_AI_ACT_PREDICATE_TYPE = 'https://gatetest.io/schemas/eu-ai-act-audit/v1';
const EU_AI_ACT_REGULATION = 'EU 2024/1689';
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MIN_LOG_RETENTION_DAYS = 180;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const MANIFEST_NAMES = new Set(['ai-system.json', 'model-card.json', 'ai-governance.json']);
const HIGH_RISK_TIERS = new Set(['high', 'high-risk', 'high_risk']);
const RDONLY_NF = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const WR_EXCL_NF = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);

const ARTICLES = Object.freeze([
  { article: 'Art.9', title: 'Risk Management System', ruleId: 'ai-act-art9-risk-management-missing' },
  { article: 'Art.10', title: 'Data and Data Governance', ruleId: 'ai-act-art10-dataset-lineage-missing' },
  { article: 'Art.12', title: 'Record-Keeping and Traceability', ruleId: 'ai-act-art12-decision-logging-disabled' },
  { article: 'Art.14', title: 'Human Oversight and Override', ruleId: 'ai-act-art14-human-oversight-absent' },
  { article: 'Art.15', title: 'Accuracy, Robustness and Cybersecurity', ruleId: 'ai-act-art15-robustness-eval-missing' },
]);

const sha256Hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
const nonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const closeQuiet = (fd) => { if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; /* error-ok: descriptor cleanup */ } } };
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64'); return buf.toString('base64') === b64 ? buf : null;
};
const safeEqualText = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

/** Read a regular file atomically with lstatSync + O_RDONLY|O_NOFOLLOW + realpath containment. */
function readRegularFileNoFollow(filePath, maxBytes = MAX_MANIFEST_BYTES, rootPrefix = null) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'EINVAL', reason: 'invalid-path' };
  const resolved = path.resolve(filePath); let fd = null;
  try {
    if (fs.lstatSync(resolved).isSymbolicLink()) return { ok: false, code: 'ELOOP', reason: 'symlink-refused' };
    fd = fs.openSync(resolved, RDONLY_NF);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOTFILE', reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, code: 'EFBIG', reason: 'file-too-large' };
    if (rootPrefix) {
      const real = fs.realpathSync(resolved);
      if (!real.startsWith(rootPrefix)) return { ok: false, code: 'EACCES', reason: 'path-escape-refused' };
      if (real !== resolved) return { ok: false, code: 'ELOOP', reason: 'symlink-refused' };
    }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) { const code = (err && err.code) || 'EIO'; return { ok: false, code, reason: code === 'ELOOP' ? 'symlink-refused' : `read-error:${code}` }; }
  finally { closeQuiet(fd); }
}

/** Write a file atomically via O_CREAT|O_EXCL|O_NOFOLLOW temp file + fsync + rename. */
function atomicWriteNoFollow(targetPath, content) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) return { ok: false, reason: 'Invalid output path' };
  const resolved = path.resolve(targetPath); const parentDir = path.dirname(resolved);
  let dirFd = null; let probeFd = null; let fd = null;
  try {
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o755 });
    if (fs.lstatSync(parentDir).isSymbolicLink()) return { ok: false, reason: `Refused symlinked parent dir: ${parentDir}` };
    dirFd = fs.openSync(parentDir, RDONLY_NF);
    if (!fs.fstatSync(dirFd).isDirectory()) return { ok: false, reason: `Parent path is not a directory: ${parentDir}` };
  } catch (err) { return { ok: false, reason: err && err.code === 'ELOOP' ? `Refused symlinked parent dir: ${parentDir}` : `Cannot access parent dir: ${err.message}` }; }
  finally { closeQuiet(dirFd); }
  try { probeFd = fs.openSync(resolved, RDONLY_NF); if (!fs.fstatSync(probeFd).isFile()) return { ok: false, reason: `Refused non-regular output file: ${resolved}` }; }
  catch (err) { if (err && err.code === 'ELOOP') return { ok: false, reason: `Refused symlinked output file: ${resolved}` }; if (!err || err.code !== 'ENOENT') return { ok: false, reason: `Cannot inspect output file: ${err.message}` }; }
  finally { closeQuiet(probeFd); }
  const tmpPath = `${resolved}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fd = fs.openSync(tmpPath, WR_EXCL_NF, 0o644);
    fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmpPath, resolved);
    return { ok: true, path: resolved };
  } catch (err) { closeQuiet(fd); try { fs.unlinkSync(tmpPath); } catch (e) { void e; /* error-ok: temp file cleanup */ } return { ok: false, reason: `Atomic write failed: ${err.message}` }; }
}

function discoverManifests(rootDir) {
  const files = []; const notChecked = []; const resolved = path.resolve(rootDir); let fd = null;
  try {
    if (fs.lstatSync(resolved).isSymbolicLink()) return { ok: false, files, notChecked: [{ path: resolved, reason: 'symlink-refused' }] };
    fd = fs.openSync(resolved, RDONLY_NF);
    if (!fs.fstatSync(fd).isDirectory()) return { ok: false, files, notChecked: [{ path: resolved, reason: 'not-a-directory' }] };
  } catch (err) { return { ok: false, files, notChecked: [{ path: resolved, reason: err && err.code === 'ELOOP' ? 'symlink-refused' : `dir-error:${(err && err.code) || 'EIO'}` }] }; }
  finally { closeQuiet(fd); }
  const realRoot = fs.realpathSync(resolved); const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const walk = (curDir, depth) => {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch (err) { notChecked.push({ path: toPosix(path.relative(realRoot, curDir) || '.'), reason: `readdir-error:${(err && err.code) || 'EIO'}` }); return; }
    entries.sort((a, b) => cmpStr(a.name, b.name));
    for (const entry of entries) {
      const full = path.join(curDir, entry.name); const rel = toPosix(path.relative(realRoot, full));
      if (entry.isSymbolicLink()) { if (MANIFEST_NAMES.has(entry.name) || entry.name === 'docs') notChecked.push({ path: rel, reason: 'symlink-refused' }); continue; }
      if (entry.isDirectory()) { if (!isExcludedDir(entry.name)) walk(full, depth + 1); }
      else if (entry.isFile() && MANIFEST_NAMES.has(entry.name)) files.push({ full, rel });
    }
  };
  walk(realRoot, 0);
  return { ok: true, realRoot, rootPrefix, files, notChecked };
}

function evaluateManifest(relPath, doc, findings) {
  const systemId = nonEmptyStr(doc.system_id) ? doc.system_id.trim() : (nonEmptyStr(doc.name) ? doc.name.trim() : path.basename(relPath, '.json'));
  const rawTier = typeof doc.risk_tier === 'string' ? doc.risk_tier.trim().toLowerCase() : '';
  const isHighRisk = HIGH_RISK_TIERS.has(rawTier);
  const push = (article, ruleId, severity, message) => findings.push({ article, ruleId, severity, file: relPath, systemId, message });

  if (isHighRisk && (doc.risk_management_enabled !== true || !nonEmptyStr(doc.risk_register_ref))) {
    push('Art.9', 'ai-act-art9-risk-management-missing', 'BLOCKED', `High-risk AI system "${systemId}" lacks an active Art. 9 risk-management plan (risk_management_enabled=true and risk_register_ref required).`);
  }
  if (doc.dataset_provenance === false || doc.bias_evaluation_completed === false || (isHighRisk && (doc.dataset_provenance !== true || doc.bias_evaluation_completed !== true))) {
    push('Art.10', 'ai-act-art10-dataset-lineage-missing', 'BLOCKED', `AI system "${systemId}" fails Art. 10 data governance (dataset_provenance and bias_evaluation_completed must both be true).`);
  }
  const retention = typeof doc.log_retention_days === 'number' && Number.isFinite(doc.log_retention_days) ? doc.log_retention_days : null;
  if (doc.automatic_logging === false || (retention !== null && retention < MIN_LOG_RETENTION_DAYS) || (isHighRisk && (doc.automatic_logging !== true || retention === null))) {
    push('Art.12', 'ai-act-art12-decision-logging-disabled', 'BLOCKED', `AI system "${systemId}" fails Art. 12 traceability (automatic_logging=true and log_retention_days >= ${MIN_LOG_RETENTION_DAYS} required).`);
  }
  if (isHighRisk && (doc.human_oversight_enabled !== true || doc.stop_button_supported !== true)) {
    push('Art.14', 'ai-act-art14-human-oversight-absent', 'BLOCKED', `High-risk AI system "${systemId}" lacks Art. 14 human oversight controls (human_oversight_enabled=true and stop_button_supported=true required).`);
  }
  const missingRobustness = doc.robustness_evaluated === false || (isHighRisk && doc.robustness_evaluated !== true);
  const missingCyber = doc.cybersecurity_hardened === false || (isHighRisk && doc.cybersecurity_hardened !== true);
  if (missingRobustness || missingCyber) {
    push('Art.15', 'ai-act-art15-robustness-eval-missing', isHighRisk && missingRobustness ? 'BLOCKED' : 'ADVISORY', `AI system "${systemId}" lacks Art. 15 robustness/cybersecurity attestation (robustness_evaluated and cybersecurity_hardened required).`);
  }
  return { systemId, riskTier: rawTier || 'unspecified' };
}

function buildArticlesMatrix(findings, inspectedCount, notCheckedCount) {
  return ARTICLES.map((meta) => {
    const hits = findings.filter((f) => f.article === meta.article);
    const status = hits.some((f) => f.severity === 'BLOCKED') ? 'BLOCKED'
      : (inspectedCount === 0 || notCheckedCount > 0 ? 'NOT CHECKED' : (hits.some((f) => f.severity === 'ADVISORY') ? 'ADVISORY' : 'PASSED'));
    return { article: meta.article, title: meta.title, ruleId: meta.ruleId, status, findings: hits.length };
  });
}

function renderMarkdown(report) {
  const lines = [
    `# EU AI Act (${EU_AI_ACT_REGULATION}) Technical Governance Audit: ${report.verdict}`,
    `- Manifests audited: ${report.inspectedFiles.length} | Blocking: ${report.counts.blocking} | Advisory: ${report.counts.advisory} | Not checked: ${report.notChecked.length}`,
    `- Evidence SHA-256: \`${report.evidenceDigestSha256}\``,
    '', '## Articles Matrix', '| Article | Requirement | Status | Findings |', '| --- | --- | --- | ---: |',
    ...report.articlesMatrix.map((a) => `| ${a.article} | ${a.title} | ${a.status} | ${a.findings} |`),
  ];
  if (report.findings.length > 0) lines.push('', '## Findings', ...report.findings.map((f) => `- **[${f.severity}]** \`${f.ruleId}\` (${f.article}) — \`${f.file}\`: ${f.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', ...report.notChecked.map((n) => `- \`${n.path}\` (${n.reason})`));
  return `${lines.join('\n')}\n`;
}

function toSarif(report) {
  const rulesById = new Map();
  const results = (report.findings || []).map((f) => {
    const level = f.severity === 'BLOCKED' ? 'error' : 'warning';
    if (!rulesById.has(f.ruleId)) rulesById.set(f.ruleId, { id: f.ruleId, shortDescription: { text: `EU AI Act ${f.article} rule ${f.ruleId}` }, defaultConfiguration: { level }, properties: { article: f.article, regulation: EU_AI_ACT_REGULATION } });
    return { ruleId: f.ruleId, level, message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: toPosix(f.file) }, region: { startLine: 1 } } }], properties: { severity: f.severity, article: f.article, systemId: f.systemId } };
  });
  return { $schema: SARIF_SCHEMA, version: '2.1.0', runs: [{ tool: { driver: { name: 'GateTest EU AI Act Auditor', version: PKG_VERSION, informationUri: 'https://gatetest.io', rules: [...rulesById.entries()].sort((a, b) => cmpStr(a[0], b[0])).map(([, d]) => d) } }, results, properties: { verdict: report.verdict, regulation: EU_AI_ACT_REGULATION, evidenceDigestSha256: report.evidenceDigestSha256, articlesMatrix: report.articlesMatrix } }] };
}

function signEuAiActReport(report, privateKeyPem, keyId) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const derivedKeyId = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: report.subjectName || 'eu-ai-act-audit', digest: { sha256: report.evidenceDigestSha256 } }], predicateType: EU_AI_ACT_PREDICATE_TYPE, predicate: { regulation: EU_AI_ACT_REGULATION, verdict: report.verdict, exitCode: report.exitCode, evidenceDigestSha256: report.evidenceDigestSha256, reportDigestSha256: report.reportDigestSha256, articlesMatrix: report.articlesMatrix, inspectedFiles: report.inspectedFiles, findings: report.findings, notChecked: report.notChecked } }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || derivedKeyId, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyEuAiActEnvelope(envelope, publicKeyPem, opts = {}) {
  const fail = (reason, status = 'invalid') => ({ verified: false, ok: false, status, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Ed25519 public key PEM is required', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${String(envelope.payloadType || '')}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or invalid canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope has no signatures');
  let pubKey; let expectedKeyId;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`); expectedKeyId = opts.keyId || keyIdForPublicKey(pubKey); }
  catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const candidates = opts.keyId ? envelope.signatures.filter((s) => s && typeof s === 'object' && safeEqualText(s.keyid, expectedKeyId)) : envelope.signatures;
  let matchedKeyId = null;
  for (const entry of candidates) {
    const sigBuf = entry && typeof entry === 'object' ? decodeStrictBase64(entry.sig) : null;
    if (sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf)) { matchedKeyId = entry.keyid || expectedKeyId; break; }
  }
  if (!matchedKeyId) return fail('Ed25519 DSSE signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== EU_AI_ACT_PREDICATE_TYPE) return fail('Unexpected in-toto statement or predicateType');
  const pred = statement.predicate;
  if (!pred || !VALID_VERDICTS.has(pred.verdict) || !SHA256_HEX_RE.test(String(pred.evidenceDigestSha256 || '')) || !Array.isArray(pred.articlesMatrix)) return fail('Invalid EU AI Act audit predicate');
  if (!safeEqualText(pred.reportDigestSha256, sha256Hex(canonicalJson({ verdict: pred.verdict, evidenceDigestSha256: pred.evidenceDigestSha256, articlesMatrix: pred.articlesMatrix, findings: pred.findings, notChecked: pred.notChecked })))) return fail('Predicate reportDigestSha256 mismatch');
  const hasBlocking = Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED');
  if (pred.verdict === 'PASSED' && (hasBlocking || !Array.isArray(pred.inspectedFiles) || pred.inspectedFiles.length === 0 || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0))) return fail('Predicate verdict contradicts findings/coverage');
  return { verified: true, ok: true, status: 'verified', keyId: matchedKeyId, verdict: pred.verdict, statement, reason: `Verified Ed25519 DSSE EU AI Act audit (keyid=${matchedKeyId}, verdict=${pred.verdict})` };
}

function auditEuAiAct(opts = {}) {
  const inspectedFiles = []; const findings = []; const notChecked = []; const targets = [];
  let subjectName = 'eu-ai-act-audit';
  if (opts.dir) { subjectName = path.basename(path.resolve(opts.dir)) || subjectName; const disc = discoverManifests(opts.dir); notChecked.push(...disc.notChecked); for (const f of disc.files) targets.push({ full: f.full, rel: f.rel, rootPrefix: disc.rootPrefix }); }
  for (const fp of Array.isArray(opts.files) ? opts.files : []) { const resolved = path.resolve(fp); targets.push({ full: resolved, rel: toPosix(path.basename(resolved)), rootPrefix: null }); }
  if (!opts.dir && targets.length === 0) notChecked.push({ path: '.', reason: 'no-targets-provided' });
  const seen = new Set();
  for (const t of targets) {
    if (seen.has(t.full)) continue;
    seen.add(t.full);
    const r = readRegularFileNoFollow(t.full, MAX_MANIFEST_BYTES, t.rootPrefix);
    if (!r.ok) { notChecked.push({ path: t.rel, reason: r.reason }); continue; }
    let doc;
    try { doc = JSON.parse(r.content); } catch (err) { notChecked.push({ path: t.rel, reason: `invalid-json:${err.message}` }); continue; }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) { notChecked.push({ path: t.rel, reason: 'manifest-not-object' }); continue; }
    const meta = evaluateManifest(t.rel, doc, findings);
    inspectedFiles.push({ path: t.rel, bytes: r.bytes, sha256: r.sha256, systemId: meta.systemId, riskTier: meta.riskTier });
  }
  inspectedFiles.sort((a, b) => cmpStr(a.path, b.path));
  notChecked.sort((a, b) => cmpStr(a.path, b.path) || cmpStr(a.reason, b.reason));
  findings.sort((a, b) => cmpStr(a.file, b.file) || cmpStr(a.article, b.article) || cmpStr(a.ruleId, b.ruleId));
  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length; const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const verdict = blocking > 0 ? 'BLOCKED' : (inspectedFiles.length === 0 || notChecked.length > 0 ? 'NOT CHECKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const exitCode = verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0);
  const articlesMatrix = buildArticlesMatrix(findings, inspectedFiles.length, notChecked.length);
  const evidenceDigestSha256 = sha256Hex(canonicalJson({ files: inspectedFiles.map((f) => ({ path: f.path, sha256: f.sha256 })), notChecked }));
  const reportDigestSha256 = sha256Hex(canonicalJson({ verdict, evidenceDigestSha256, articlesMatrix, findings, notChecked }));
  const report = { schemaVersion: 1, regulation: EU_AI_ACT_REGULATION, subjectName, verdict, exitCode, evidenceDigestSha256, reportDigestSha256, counts: { blocking, advisory, notChecked: notChecked.length }, articlesMatrix, inspectedFiles, findings, notChecked };
  report.markdown = renderMarkdown(report);
  report.dsse = opts.privateKeyPem ? signEuAiActReport(report, opts.privateKeyPem, opts.keyId) : null;
  return report;
}

module.exports = { EU_AI_ACT_PREDICATE_TYPE, EU_AI_ACT_REGULATION, ARTICLES, auditEuAiAct, toSarif, renderMarkdown, signEuAiActReport, verifyEuAiActEnvelope, readRegularFileNoFollow, atomicWriteNoFollow };
