'use strict';

/** Offline Zero-Egress SLSA v1.0 / v0.2 Build Provenance Verifier (atomic O_NOFOLLOW I/O, SARIF 2.1.0, Ed25519 DSSE v1). */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const PKG_VERSION = require('../../package.json').version;

const SLSA_PROVENANCE_V1 = 'https://slsa.dev/provenance/v1';
const SLSA_PROVENANCE_V02 = 'https://slsa.dev/provenance/v0.2';
const SLSA_VERIFY_PREDICATE_TYPE = 'https://gatetest.io/schemas/slsa-provenance-verification/v1';
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const TOOL_INFO_URI = 'https://gatetest.io';
const MAX_PROVENANCE_BYTES = 16 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const failRes = (code, reason) => ({ ok: false, code, reason });
const isRefusal = (code) => code === 'symlink-refused' || code === 'path-traversal' || code === 'not-regular-file';
const isWithinRoot = (root, cand) => { const r = path.relative(root, cand); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const closeQuiet = (fd) => { try { fs.closeSync(fd); } catch { /* error-ok: descriptor cleanup */ } };
const safeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a.toLowerCase(), 'utf8'), Buffer.from(b.toLowerCase(), 'utf8'));
const decodeStrictBase64 = (v) => { if (typeof v !== 'string' || !v.length || v.length % 4 !== 0 || !STRICT_B64_RE.test(v)) return null; const b = Buffer.from(v, 'base64'); return b.toString('base64') === v ? b : null; };

function openRegularNoFollow(absPath, label) {
  let fd;
  try { fd = fs.openSync(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return failRes('symlink-refused', `Symlink refused: ${label}`);
    if (err && err.code === 'ENOENT') return failRes('file-not-found', `File not found: ${label}`);
    return failRes('file-unreadable', `Cannot open ${label}: ${err.code || err.message}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) { closeQuiet(fd); return failRes('not-regular-file', `Not a regular file: ${label}`); }
    return { ok: true, fd, size: st.size };
  } catch (err) { closeQuiet(fd); return failRes('file-unreadable', `Cannot stat ${label}: ${err.code || err.message}`); }
}

function readRegularFileAtomic(filePath, maxBytes = MAX_PROVENANCE_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return failRes('invalid-path', 'Empty or invalid file path');
  const opened = openRegularNoFollow(path.resolve(filePath), filePath);
  if (!opened.ok) return opened;
  try {
    if (opened.size > maxBytes) return failRes('file-too-large', `File exceeds ${maxBytes} bytes: ${filePath}`);
    return { ok: true, buffer: fs.readFileSync(opened.fd), bytes: opened.size };
  } catch (err) { return failRes('file-unreadable', `Cannot read ${filePath}: ${err.code || err.message}`); }
  finally { closeQuiet(opened.fd); }
}

function writeFileAtomic(outPath, text) {
  const abs = path.resolve(outPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, abs);
    return abs;
  } catch (err) {
    if (fd !== undefined) closeQuiet(fd);
    try { fs.rmSync(tmp, { force: true }); } catch { /* error-ok: temp file cleanup */ }
    throw err;
  }
}

function hashFileStreamingAtomic(filePath, rootReal = null) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return failRes('path-traversal', 'Invalid artifact path');
  const isRel = Boolean(rootReal && !path.isAbsolute(filePath));
  let absPath = path.resolve(filePath);
  if (isRel) {
    if (filePath.startsWith('/') || filePath.startsWith('\\') || WINDOWS_DRIVE_RE.test(filePath)) return failRes('path-traversal', `Absolute subject path refused: ${filePath}`);
    const segs = filePath.split(/[/\\]+/).filter((s) => s.length > 0 && s !== '.');
    if (segs.length === 0 || segs.some((s) => s === '..')) return failRes('path-traversal', `Path traversal refused: ${filePath}`);
    absPath = path.resolve(rootReal, ...segs);
    if (!isWithinRoot(rootReal, absPath)) return failRes('path-traversal', `Path escapes artifactDir: ${filePath}`);
  }
  if (rootReal) {
    let parentReal;
    try { parentReal = fs.realpathSync(path.dirname(absPath)); } catch (err) { return failRes(err && err.code === 'ENOENT' ? 'file-not-found' : 'file-unreadable', `Artifact parent unavailable: ${filePath}`); }
    if (!isWithinRoot(rootReal, parentReal) || (isRel && parentReal !== path.dirname(absPath))) return failRes('symlink-refused', `Symlink escape refused: ${filePath}`);
  }
  const opened = openRegularNoFollow(absPath, filePath);
  if (!opened.ok) return opened;
  try {
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let totalBytes = 0; let n;
    while ((n = fs.readSync(opened.fd, chunk, 0, chunk.length, null)) > 0) { hash.update(n === chunk.length ? chunk : chunk.subarray(0, n)); totalBytes += n; }
    return { ok: true, sha256: hash.digest('hex'), bytes: totalBytes };
  } catch (err) { return failRes('file-unreadable', `Cannot hash artifact ${filePath}: ${err.code || err.message}`); }
  finally { closeQuiet(opened.fd); }
}

function normalizeRepoUri(uri) {
  if (typeof uri !== 'string' || !uri.trim()) return '';
  const clean = uri.trim().replace(/^git\+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const idx = clean.indexOf('://');
  if (idx <= 0) return clean;
  const rest = clean.slice(idx + 3);
  const slash = rest.indexOf('/');
  return `${clean.slice(0, idx).toLowerCase()}://${(slash === -1 ? rest : rest.slice(0, slash)).toLowerCase()}${slash === -1 ? '' : rest.slice(slash)}`;
}

function extractSlsaFields(statement) {
  const pred = statement.predicate || {};
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  if (statement.predicateType === SLSA_PROVENANCE_V1) {
    const ext = (pred.buildDefinition && pred.buildDefinition.externalParameters) || {};
    const srcRaw = ext.source && typeof ext.source === 'object' ? (ext.source.uri || ext.source.repository) : ext.source;
    const repo = [srcRaw, ext.workflow && ext.workflow.repository, ext.repository].map(str).find(Boolean) || null;
    const rd = pred.runDetails || {};
    return { slsaVersion: '1.0', builderId: str(rd.builder && rd.builder.id), sourceRepo: repo, invocationId: str(rd.metadata && rd.metadata.invocationId), deps: Array.isArray(pred.buildDefinition && pred.buildDefinition.resolvedDependencies) ? pred.buildDefinition.resolvedDependencies : [] };
  }
  return { slsaVersion: '0.2', builderId: str(pred.builder && pred.builder.id), sourceRepo: str(pred.invocation && pred.invocation.configSource && pred.invocation.configSource.uri), invocationId: str(pred.metadata && pred.metadata.buildInvocationId), deps: Array.isArray(pred.materials) ? pred.materials : [] };
}

function verifyDsseEd25519(envelope, publicKeyPem) {
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return { ok: false, configError: true, reason: `Public key must be ed25519, got "${pubKey.asymmetricKeyType}"` };
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return { ok: false, configError: true, reason: `Invalid public key PEM: ${err.message}` }; }
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return { ok: false, reason: 'DSSE envelope contains no signatures' };
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return { ok: false, reason: 'DSSE payload is not valid canonical base64' };
  const pae = dssePae(envelope.payloadType, payloadBuf);
  for (const e of envelope.signatures) {
    if (!e || typeof e !== 'object') continue;
    if (typeof e.keyid === 'string' && e.keyid.trim() && !safeHexEqual(e.keyid.trim(), expectedKeyId)) continue;
    const sigBuf = decodeStrictBase64(e.sig);
    if (sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf)) return { ok: true, keyId: expectedKeyId };
  }
  return { ok: false, reason: 'Ed25519 DSSE PAE signature verification failed against trusted public key' };
}

function buildReport(b) {
  const findings = b.findings || [];
  const notChecked = b.notChecked || [];
  const hasBlocked = findings.some((f) => f.severity === 'BLOCKED');
  const hasAdvisory = findings.some((f) => f.severity === 'ADVISORY');
  const verdict = notChecked.length > 0 ? 'NOT CHECKED' : (hasBlocked ? 'BLOCKED' : (hasAdvisory ? 'ADVISORY' : 'PASSED'));
  const slsaLevel = (verdict === 'PASSED' || verdict === 'ADVISORY')
    ? (b.signatureStatus === 'verified' && b.builderVerified && b.repoVerified && b.artifactVerified && !hasAdvisory ? 'SLSA_BUILD_L3' : (b.signatureStatus === 'verified' && b.builderId ? 'SLSA_BUILD_L2' : 'SLSA_BUILD_L1'))
    : 'UNVERIFIED';
  const core = { verdict, slsaLevel, slsaVersion: b.slsaVersion || null, builderId: b.builderId || null, sourceRepo: b.sourceRepo || null, signatureStatus: b.signatureStatus || 'not-checked', subjects: b.subjects || [], findings, notChecked };
  return { schema: SLSA_VERIFY_PREDICATE_TYPE, ...core, exitCode: verdict === 'NOT CHECKED' ? 2 : (verdict === 'BLOCKED' ? 1 : 0), provenancePath: b.provenancePath || null, signerKeyId: b.signerKeyId || null, verificationDigestSha256: sha256Hex(canonicalJson(core)), verifiedAt: b.verifiedAt || new Date().toISOString() };
}

function verifySlsaProvenance(input, opts = {}) {
  const findings = [];
  const notChecked = [];
  const label = typeof input === 'string' && !input.trim().startsWith('{') ? input : (opts.provenancePath || 'provenance.json');
  const addFinding = (ruleId, severity, cwe, message) => findings.push({ ruleId, severity, cwe, file: label, message });
  const abort = (target, reason) => { notChecked.push({ path: target, reason }); return buildReport({ provenancePath: label, notChecked, verifiedAt: opts.verifiedAt }); };

  let rawObj = input;
  if (typeof input === 'string') {
    let text = input.trim();
    if (!text.startsWith('{')) {
      const r = readRegularFileAtomic(input, opts.maxBytes || MAX_PROVENANCE_BYTES);
      if (!r.ok) return abort(label, `${r.code}:${r.reason}`);
      text = r.buffer.toString('utf8');
    }
    try { rawObj = JSON.parse(text); } catch (err) { return abort(label, `invalid-json:${err.message}`); }
  }
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return abort(label, 'invalid-provenance:expected JSON object');

  const isDsse = typeof rawObj.payloadType === 'string' && typeof rawObj.payload === 'string' && Array.isArray(rawObj.signatures);
  let statement = rawObj; let signatureStatus = isDsse ? 'unverified' : 'unsigned'; let signerKeyId = null;
  if (isDsse) {
    if (rawObj.payloadType !== DSSE_PAYLOAD_TYPE) return abort(label, `unsupported-dsse-payloadType:${rawObj.payloadType}`);
    const payloadBuf = decodeStrictBase64(rawObj.payload);
    if (!payloadBuf) return abort(label, 'invalid-dsse-payload-base64');
    try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return abort(label, `invalid-statement-json:${err.message}`); }
    if (opts.publicKeyPem) {
      const sigRes = verifyDsseEd25519(rawObj, opts.publicKeyPem);
      if (sigRes.configError) return abort(label, `invalid-public-key:${sigRes.reason}`);
      if (sigRes.ok) { signatureStatus = 'verified'; signerKeyId = sigRes.keyId; }
      else { signatureStatus = 'invalid'; addFinding('security:slsa-invalid-dsse-signature', 'BLOCKED', 'CWE-347', sigRes.reason); }
    } else if (opts.requireSignature === true) { signatureStatus = 'invalid'; addFinding('security:slsa-invalid-dsse-signature', 'BLOCKED', 'CWE-347', 'Signature required without trusted public key'); }
  } else if (opts.requireSignature === true) addFinding('security:slsa-invalid-dsse-signature', 'BLOCKED', 'CWE-347', 'Provenance is unsigned while signature is required');

  if (!statement || typeof statement !== 'object' || statement._type !== IN_TOTO_STATEMENT_TYPE
    || (statement.predicateType !== SLSA_PROVENANCE_V1 && statement.predicateType !== SLSA_PROVENANCE_V02)
    || !Array.isArray(statement.subject) || statement.subject.length === 0 || !statement.predicate || typeof statement.predicate !== 'object') {
    return abort(label, 'unsupported-slsa-statement:expected in-toto v1 with SLSA v1.0 or v0.2 predicate');
  }

  const fields = extractSlsaFields(statement);
  const allowedBuilders = Array.isArray(opts.allowedBuilders) ? opts.allowedBuilders.map((b) => String(b).trim()).filter(Boolean) : [];
  const builderVerified = Boolean(fields.builderId && allowedBuilders.length > 0 && allowedBuilders.includes(fields.builderId));
  if (!fields.builderId || (allowedBuilders.length > 0 && !builderVerified)) addFinding('security:slsa-untrusted-builder', 'BLOCKED', 'CWE-829', fields.builderId ? `Builder "${fields.builderId}" not in allowedBuilders` : 'Provenance missing builder.id');
  const expectedRepo = typeof opts.expectedRepo === 'string' ? opts.expectedRepo.trim() : '';
  const repoVerified = Boolean(expectedRepo && fields.sourceRepo && normalizeRepoUri(fields.sourceRepo) === normalizeRepoUri(expectedRepo));
  if (expectedRepo && !repoVerified) addFinding('security:slsa-source-repo-mismatch', 'BLOCKED', 'CWE-345', `Source repo "${fields.sourceRepo || '<missing>'}" does not match "${expectedRepo}"`);

  const subjects = statement.subject.map((s) => ({ name: typeof s.name === 'string' ? s.name : '', sha256: s && s.digest && typeof s.digest.sha256 === 'string' ? s.digest.sha256.toLowerCase() : null, actualSha256: null, matched: null }));
  let artifactVerified = false; let rootReal = null;
  if (opts.artifactDir) {
    try { rootReal = fs.realpathSync(path.resolve(opts.artifactDir)); } catch (err) { return abort(opts.artifactDir, `artifact-dir-unreadable:${err.code || err.message}`); }
  }
  const targets = opts.artifactPath ? [{ target: opts.artifactPath }] : (rootReal ? subjects.map((s) => ({ target: s.name, subject: s })) : []);
  if (targets.length > 0) {
    let allMatched = true;
    for (const item of targets) {
      const hashRes = hashFileStreamingAtomic(item.target, rootReal);
      if (!hashRes.ok) {
        if (isRefusal(hashRes.code)) return abort(item.target, `${hashRes.code}:${hashRes.reason}`);
        allMatched = false; if (item.subject) item.subject.matched = false;
        addFinding('security:slsa-subject-digest-mismatch', 'BLOCKED', 'CWE-354', hashRes.reason); continue;
      }
      const base = path.basename(item.target);
      const named = subjects.filter((s) => s.name === base || path.basename(s.name) === base);
      const cands = item.subject ? [item.subject] : (named.length > 0 ? named : subjects);
      const match = cands.find((s) => s.sha256 && SHA256_HEX_RE.test(s.sha256) && safeHexEqual(s.sha256, hashRes.sha256));
      for (const s of cands) { s.actualSha256 = hashRes.sha256; s.matched = Boolean(match && s === match); }
      if (!match) { allMatched = false; addFinding('security:slsa-subject-digest-mismatch', 'BLOCKED', 'CWE-354', `Artifact "${base}" SHA-256 (${hashRes.sha256}) mismatches provenance subject`); }
    }
    artifactVerified = allMatched;
  }

  const missingMeta = [];
  if (!fields.invocationId) missingMeta.push('invocationId');
  const hasDeps = fields.deps.length > 0 && fields.deps.every((d) => d && typeof d === 'object' && d.digest && typeof d.digest === 'object' && Object.values(d.digest).some((v) => typeof v === 'string' && v.trim().length > 0));
  if (!hasDeps) missingMeta.push(fields.slsaVersion === '1.0' ? 'resolvedDependencies with digests' : 'materials with digests');
  if (missingMeta.length > 0) addFinding('security:slsa-incomplete-build-metadata', 'ADVISORY', 'CWE-778', `Provenance missing ${missingMeta.join(' and ')}`);

  return buildReport({ provenancePath: label, slsaVersion: fields.slsaVersion, builderId: fields.builderId, sourceRepo: fields.sourceRepo, signatureStatus, signerKeyId, subjects, findings, notChecked, builderVerified, repoVerified, artifactVerified, verifiedAt: opts.verifiedAt });
}

function toSarif(report) {
  const rep = report && typeof report === 'object' ? report : {};
  const rulesMap = new Map(); const results = [];
  for (const f of Array.isArray(rep.findings) ? rep.findings : []) {
    const level = f.severity === 'BLOCKED' ? 'error' : 'warning';
    if (!rulesMap.has(f.ruleId)) rulesMap.set(f.ruleId, { id: f.ruleId, shortDescription: { text: `SLSA provenance rule ${f.ruleId}` }, defaultConfiguration: { level }, properties: { cwe: f.cwe || null } });
    results.push({ ruleId: f.ruleId, level, message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: String(f.file || rep.provenancePath || 'provenance.json').replace(/\\/g, '/') }, region: { startLine: 1 } } }], properties: { severity: f.severity, cwe: f.cwe || null } });
  }
  return { $schema: SARIF_SCHEMA, version: '2.1.0', runs: [{ tool: { driver: { name: 'GateTest SLSA Provenance Verifier', version: PKG_VERSION, informationUri: TOOL_INFO_URI, rules: [...rulesMap.values()].sort((a, b) => a.id.localeCompare(b.id)) } }, results, properties: { verdict: rep.verdict || 'NOT CHECKED', slsaLevel: rep.slsaLevel || 'UNVERIFIED', verificationDigestSha256: rep.verificationDigestSha256 || null, notCheckedCount: Array.isArray(rep.notChecked) ? rep.notChecked.length : 0 } }] };
}

function renderMarkdown(report) {
  const lines = [`# SLSA Provenance Verification: ${report.verdict}`, `- **SLSA Level:** \`${report.slsaLevel}\` (schema: ${report.slsaVersion || 'unknown'})`, `- **Builder:** \`${report.builderId || 'none'}\` | **Source Repo:** \`${report.sourceRepo || 'none'}\` | **Signature:** \`${report.signatureStatus}\``, `- **Verification SHA-256:** \`${report.verificationDigestSha256}\``];
  if (report.findings.length > 0) lines.push('', '## Findings', ...report.findings.map((f) => `- **[${f.severity}]** \`${f.ruleId}\` (${f.cwe}): ${f.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', ...report.notChecked.map((n) => `- \`${n.path}\` (${n.reason})`));
  return `${lines.join('\n')}\n`;
}

function signSlsaVerificationReport(report, privateKeyPem) {
  if (!report || typeof report !== 'object' || !VALID_VERDICTS.has(report.verdict)) throw new TypeError('Valid verification report is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: path.basename(String(report.provenancePath || 'slsa-provenance')), digest: { sha256: report.verificationDigestSha256 } }], predicateType: SLSA_VERIFY_PREDICATE_TYPE, predicate: report }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifySlsaVerificationEnvelope(envelope, publicKeyPem) {
  const fail = (reason) => ({ ok: false, verified: false, reason });
  if (!envelope || typeof envelope !== 'object' || envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail('Invalid DSSE v1 envelope');
  const sigRes = verifyDsseEd25519(envelope, publicKeyPem);
  if (!sigRes.ok) return fail(sigRes.reason);
  let statement;
  try { statement = JSON.parse(decodeStrictBase64(envelope.payload).toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== SLSA_VERIFY_PREDICATE_TYPE) return fail('Unexpected in-toto statement or predicateType');
  const pred = statement.predicate;
  if (!pred || !VALID_VERDICTS.has(pred.verdict)) return fail('Invalid verification predicate verdict');
  if (pred.verdict === 'PASSED' && ((Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED')) || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0))) return fail('Honesty violation in attested verification report');
  return { ok: true, verified: true, keyId: sigRes.keyId, verdict: pred.verdict, slsaLevel: pred.slsaLevel, statement };
}

module.exports = { SLSA_PROVENANCE_V1, SLSA_PROVENANCE_V02, SLSA_VERIFY_PREDICATE_TYPE, readRegularFileAtomic, writeFileAtomic, hashFileStreamingAtomic, verifySlsaProvenance, toSarif, renderMarkdown, signSlsaVerificationReport, verifySlsaVerificationEnvelope };
