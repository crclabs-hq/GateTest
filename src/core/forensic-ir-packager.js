'use strict';

/** Offline Forensic IR Playbook, Evidence Chain-of-Custody & Tamper-Evident Bundle Packager (Ed25519 DSSE v1). */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const BUNDLE_SCHEMA = 'https://gatetest.io/schemas/forensic-custody-bundle/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_EVIDENCE_BYTES = 32 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const EU_CRA_MAX_HOURS = 24;
const GDPR_MAX_HOURS = 72;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DEFAULT_CONTAINMENT = Object.freeze([
  'Isolate affected workloads and preserve volatile forensic state offline',
  'Revoke compromised credentials, sessions, and signing keys',
  'Seal tamper-evident evidence bundle with Ed25519 chain-of-custody attestation',
]);

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const codedErr = (msg, code) => Object.assign(new Error(msg), { code });
const cmpAscii = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const isWithinRoot = (rootReal, cand) => cand === rootReal || cand.startsWith(rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`);

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function openNoFollow(filePath, flags, mode, label) {
  const resolved = path.resolve(String(filePath));
  try { return { resolved, fd: fs.openSync(resolved, flags | O_NOFOLLOW, mode) }; } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) throw codedErr(`Symlink refused by O_NOFOLLOW for ${label}: ${resolved}`, 'ELOOP');
    throw err;
  }
}

function readFileNoFollow(filePath, label = 'file', maxBytes = MAX_BUNDLE_BYTES) {
  const { resolved, fd } = openNoFollow(filePath, fs.constants.O_RDONLY, undefined, label);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw codedErr(`${label} must be a regular file: ${resolved}`, 'EINVAL');
    if (st.size > maxBytes) throw codedErr(`${label} exceeds limit (${st.size} > ${maxBytes}B)`, 'EFBIG');
    return { path: resolved, content: fs.readFileSync(fd, 'utf8') };
  } finally { fs.closeSync(fd); }
}

function writeFileAtomicNoFollow(destPath, content, label = 'output') {
  const resolved = path.resolve(String(destPath));
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o755 });
  const { fd } = openNoFollow(resolved, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o644, label);
  try {
    if (!fs.fstatSync(fd).isFile()) throw codedErr(`${label} destination must be a regular file: ${resolved}`, 'EINVAL');
    fs.writeFileSync(fd, Buffer.from(content, 'utf8'));
    fs.fsyncSync(fd);
    return resolved;
  } finally { fs.closeSync(fd); }
}

function hashFileNoFollow(filePath, maxBytes = MAX_EVIDENCE_BYTES) {
  const { resolved, fd } = openNoFollow(filePath, fs.constants.O_RDONLY, undefined, 'evidence');
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw codedErr(`Not a regular file: ${resolved}`, 'EINVAL');
    if (st.size > maxBytes) throw codedErr(`File exceeds limit (${st.size} > ${maxBytes}B)`, 'EFBIG');
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(65536);
    let total = 0;
    let n = 0;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) { hash.update(n === buf.length ? buf : buf.subarray(0, n)); total += n; }
    return { sha256: hash.digest('hex'), bytes: total };
  } finally { fs.closeSync(fd); }
}

function walkEvidenceDir(evidenceDir) {
  const resolved = path.resolve(String(evidenceDir || ''));
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return null;
  const rootReal = fs.realpathSync(resolved);
  const artifacts = [];
  const walk = (dirAbs, ancestors) => {
    for (const e of fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => cmpAscii(a.name, b.name))) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(dirAbs, e.name);
      if (e.isDirectory()) {
        if (isExcludedDirAt(ancestors, e.name)) continue;
        const realChild = fs.realpathSync(full);
        if (isWithinRoot(rootReal, realChild)) walk(realChild, [...ancestors, e.name]);
      } else if (e.isFile()) {
        const realFile = fs.realpathSync(full);
        if (!isWithinRoot(rootReal, realFile)) continue;
        const d = hashFileNoFollow(realFile);
        artifacts.push({ path: path.relative(rootReal, realFile).split(path.sep).join('/'), sha256: d.sha256, bytes: d.bytes });
      }
    }
  };
  walk(rootReal, []);
  artifacts.sort((a, b) => cmpAscii(a.path, b.path));
  return { rootReal, artifacts };
}

const computeRootDigest = (arts) => sha256(canonicalJson(
  arts.map((a) => ({ path: String(a.path), sha256: String(a.sha256), bytes: Number(a.bytes) })).sort((a, b) => cmpAscii(a.path, b.path))
));

function signDsse(manifest, privateKeyPem, opts = {}) {
  if (!isObj(manifest) || !privateKeyPem) throw new TypeError('Manifest object and Ed25519 private key PEM are required');
  const priv = crypto.createPrivateKey(privateKeyPem);
  if (priv.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported key type "${priv.asymmetricKeyType}"; expected ed25519`);
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: String(manifest.incidentId || 'forensic-bundle'), digest: { sha256: manifest.bundleRootDigest || sha256(canonicalJson(manifest)) } }],
    predicateType: BUNDLE_SCHEMA,
    predicate: manifest,
  };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(priv));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), priv).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }], issuedAt: opts.issuedAt || manifest.collectedAt || null };
}

function verifyDsse(envelope, publicKeyPem) {
  const fail = (reason) => ({ ok: false, verified: false, keyId: null, statement: null, manifest: null, reason });
  if (!isObj(envelope) || !publicKeyPem) return fail('DSSE envelope object and Ed25519 public key PEM are required');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or not canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope missing signatures');

  let pub;
  let expectedKeyId;
  try {
    pub = crypto.createPublicKey(publicKeyPem);
    if (pub.asymmetricKeyType !== 'ed25519') return fail(`Public key must be ed25519, got "${pub.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pub);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }

  const matching = envelope.signatures.filter((s) => isObj(s) && safeEq(s.keyid, expectedKeyId));
  if (matching.length === 0) return fail(`No DSSE signature matches trusted keyid "${expectedKeyId}"`);
  const pae = dssePae(envelope.payloadType, payloadBuf);
  let validSig = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pub, sigBuf)) { validSig = true; break; } } catch (err) { return fail(`Signature error: ${err.message}`); }
  }
  if (!validSig) return fail('DSSE Ed25519 cryptographic signature verification failed');

  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid DSSE statement JSON: ${err.message}`); }
  if (!isObj(statement) || statement._type !== IN_TOTO_STATEMENT_TYPE) return fail('Invalid in-toto Statement v1 _type');
  if (statement.predicateType !== BUNDLE_SCHEMA || !isObj(statement.predicate)) return fail(`Unexpected predicateType "${statement.predicateType}"`);
  return { ok: true, verified: true, keyId: expectedKeyId, statement, manifest: statement.predicate, reason: `Verified Ed25519 DSSE forensic custody bundle (keyid=${expectedKeyId})` };
}

function buildForensicBundle(evidenceDir, opts = {}) {
  const walked = walkEvidenceDir(evidenceDir);
  if (!walked || walked.artifacts.length === 0) {
    return { status: 'NOT CHECKED', exitCode: 0, schema: BUNDLE_SCHEMA, signed: false, reason: 'No evidence artifacts found in target directory', manifest: null, envelope: null, bundleRootDigest: null, artifactCount: 0, findings: [] };
  }
  const collectedAt = opts.collectedAt || new Date().toISOString();
  const incidentId = String(opts.incidentId || '').trim();
  const collector = String(opts.collector || '').trim();
  const bundleRootDigest = computeRootDigest(walked.artifacts);
  const irPlaybook = opts.irPlaybook === null ? null : (isObj(opts.irPlaybook) ? opts.irPlaybook : {
    containmentSteps: Array.isArray(opts.containmentSteps) ? opts.containmentSteps : [...DEFAULT_CONTAINMENT],
    notificationWindowHours: opts.notificationWindowHours !== undefined ? opts.notificationWindowHours : EU_CRA_MAX_HOURS,
    frameworks: ['EU-CRA-24h', 'GDPR-72h'],
  });
  const manifest = {
    schema: BUNDLE_SCHEMA, incidentId, collectedAt, collector, severity: String(opts.severity || 'high').toLowerCase(), summary: String(opts.summary || '').trim(),
    custodyLog: [{ action: 'acquired', actor: collector, timestamp: collectedAt, artifactCount: walked.artifacts.length, bundleRootDigest }],
    irPlaybook, artifacts: walked.artifacts, bundleRootDigest,
  };
  const envelope = opts.signKeyPem ? signDsse(manifest, opts.signKeyPem, { issuedAt: collectedAt }) : null;
  return { status: 'PASSED', exitCode: 0, schema: BUNDLE_SCHEMA, signed: Boolean(envelope), manifest, envelope, bundleRootDigest, artifactCount: walked.artifacts.length, findings: [] };
}

function finalizeReport(base, findings, strict) {
  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const status = base.forceStatus || (blocking > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'));
  return { ...base, forceStatus: undefined, status, exitCode: status === 'BLOCKED' || (strict && status === 'ADVISORY') ? 1 : 0, counts: { total: findings.length, blocking, advisory }, findings };
}

function verifyForensicBundle(bundleOrEnvelope, evidenceDir, opts = {}) {
  const strict = opts.strict === true;
  if (!isObj(bundleOrEnvelope) || !evidenceDir || !fs.existsSync(evidenceDir) || !fs.statSync(evidenceDir).isDirectory()) {
    return finalizeReport({ forceStatus: 'NOT CHECKED', schema: BUNDLE_SCHEMA, incidentId: null, signed: false, signatureVerified: false, keyId: null, checkedArtifacts: 0, bundleRootDigest: null, reason: 'Missing forensic bundle manifest or evidence directory' }, [], strict);
  }
  const findings = [];
  let manifest = null;
  let signed = false;
  let signatureVerified = false;
  let keyId = null;

  const env = isObj(bundleOrEnvelope.envelope) ? bundleOrEnvelope.envelope : (bundleOrEnvelope.payloadType && bundleOrEnvelope.payload ? bundleOrEnvelope : null);
  if (env) {
    signed = true;
    if (opts.publicKeyPem) {
      const dsse = verifyDsse(env, opts.publicKeyPem);
      if (!dsse.ok) {
        findings.push({ rule: 'security:forensic-signature-invalid', severity: 'BLOCKED', location: 'dsse', message: dsse.reason });
        return finalizeReport({ schema: BUNDLE_SCHEMA, incidentId: null, signed: true, signatureVerified: false, keyId: null, checkedArtifacts: 0, bundleRootDigest: null }, findings, strict);
      }
      ({ keyId, manifest } = dsse);
      signatureVerified = true;
    } else {
      findings.push({ rule: 'security:forensic-unsigned-bundle', severity: 'ADVISORY', location: 'dsse', message: 'Signed DSSE bundle not cryptographically verified (no Ed25519 public key supplied).' });
      const buf = decodeStrictBase64(env.payload);
      try { manifest = buf ? JSON.parse(buf.toString('utf8')).predicate : null; } catch (err) { manifest = null; }
    }
  } else {
    manifest = isObj(bundleOrEnvelope.manifest) ? bundleOrEnvelope.manifest : bundleOrEnvelope;
    findings.push({ rule: 'security:forensic-unsigned-bundle', severity: 'ADVISORY', location: 'manifest', message: 'Forensic custody bundle is not signed with an Ed25519 DSSE v1 envelope.' });
  }

  if (!isObj(manifest)) {
    findings.push({ rule: 'data-integrity:forensic-missing-custody-metadata', severity: 'BLOCKED', location: 'manifest', message: 'Forensic bundle manifest is missing or malformed.' });
    return finalizeReport({ schema: BUNDLE_SCHEMA, incidentId: null, signed, signatureVerified, keyId, checkedArtifacts: 0, bundleRootDigest: null }, findings, strict);
  }

  const missingMeta = [
    typeof manifest.incidentId === 'string' && manifest.incidentId.trim() ? null : 'incidentId',
    typeof manifest.collector === 'string' && manifest.collector.trim() ? null : 'collector',
    Array.isArray(manifest.custodyLog) && manifest.custodyLog.length > 0 && manifest.custodyLog.every((e) => isObj(e) && e.action && e.actor && e.timestamp) ? null : 'custodyLog',
    Array.isArray(manifest.artifacts) ? null : 'artifacts',
  ].filter(Boolean);
  if (missingMeta.length > 0) findings.push({ rule: 'data-integrity:forensic-missing-custody-metadata', severity: 'BLOCKED', location: 'manifest', message: `Missing required chain-of-custody metadata: ${missingMeta.join(', ')}.` });
  if (Array.isArray(manifest.artifacts) && manifest.artifacts.length === 0 && missingMeta.length === 0) {
    return finalizeReport({ forceStatus: 'NOT CHECKED', schema: BUNDLE_SCHEMA, incidentId: manifest.incidentId, signed, signatureVerified, keyId, checkedArtifacts: 0, bundleRootDigest: manifest.bundleRootDigest || null, reason: 'Bundle manifest contains zero evidence artifacts' }, [], strict);
  }

  const rootReal = fs.realpathSync(path.resolve(evidenceDir));
  let checkedArtifacts = 0;
  if (Array.isArray(manifest.artifacts) && manifest.artifacts.length > 0) {
    const expectedRoot = computeRootDigest(manifest.artifacts);
    if (!safeEq(manifest.bundleRootDigest, expectedRoot)) findings.push({ rule: 'data-integrity:forensic-digest-mismatch', severity: 'BLOCKED', location: 'manifest:bundleRootDigest', message: `Bundle root digest mismatch (expected ${expectedRoot}).` });
    for (const art of manifest.artifacts) {
      const rel = isObj(art) && typeof art.path === 'string' ? art.path : '';
      const targetAbs = rel && !path.isAbsolute(rel) && !rel.split('/').includes('..') ? path.resolve(rootReal, rel) : null;
      if (!targetAbs || !isWithinRoot(rootReal, targetAbs)) {
        findings.push({ rule: 'data-integrity:forensic-digest-mismatch', severity: 'BLOCKED', location: rel || 'artifact', message: `Unsafe artifact path "${rel}".` });
        continue;
      }
      checkedArtifacts += 1;
      let actual;
      try { actual = hashFileNoFollow(targetAbs); } catch (err) {
        findings.push({ rule: 'data-integrity:forensic-digest-mismatch', severity: 'BLOCKED', location: rel, message: `Evidence artifact missing or unreadable (${err.code || err.message}): "${rel}".` });
        continue;
      }
      if (!safeEq(actual.sha256, art.sha256) || actual.bytes !== art.bytes) {
        findings.push({ rule: 'data-integrity:forensic-digest-mismatch', severity: 'BLOCKED', location: rel, message: `SHA-256/size tamper detected for "${rel}" (expected ${art.sha256} [${art.bytes}B], got ${actual.sha256} [${actual.bytes}B]).` });
      }
    }
  }

  const pb = manifest.irPlaybook;
  const stepsOk = isObj(pb) && Array.isArray(pb.containmentSteps) && pb.containmentSteps.length > 0 && pb.containmentSteps.every((s) => typeof s === 'string' && s.trim().length > 0);
  const hours = isObj(pb) ? Number(pb.notificationWindowHours) : NaN;
  if (!stepsOk || !(Number.isFinite(hours) && hours > 0 && hours <= EU_CRA_MAX_HOURS)) {
    const why = !stepsOk ? 'missing containmentSteps' : `notificationWindowHours=${hours} exceeds EU CRA ${EU_CRA_MAX_HOURS}h (GDPR ${GDPR_MAX_HOURS}h)`;
    findings.push({ rule: 'security:ir-playbook-incomplete', severity: 'ADVISORY', location: 'manifest:irPlaybook', message: `Incident-response playbook incomplete (${why}).` });
  }
  return finalizeReport({ schema: BUNDLE_SCHEMA, incidentId: manifest.incidentId || null, signed, signatureVerified, keyId, checkedArtifacts, bundleRootDigest: manifest.bundleRootDigest || null }, findings, strict);
}

function formatMarkdown(report) {
  const lines = [
    '# GateTest Forensic Chain-of-Custody Verification Report', '',
    `- **Status:** ${report.status} | **Incident:** \`${report.incidentId || 'unspecified'}\``,
    `- **DSSE Signature:** ${report.signatureVerified ? `VERIFIED (\`${report.keyId}\`)` : (report.signed ? 'UNVERIFIED' : 'UNSIGNED')}`,
    `- **Artifacts Checked:** ${report.checkedArtifacts || 0} | **Root Digest:** \`${report.bundleRootDigest || 'unavailable'}\``,
  ];
  if (report.reason) lines.push(`- **Reason:** ${report.reason}`);
  lines.push('');
  if (!report.findings || report.findings.length === 0) lines.push(report.status === 'PASSED' ? 'All forensic chain-of-custody checks passed.' : 'No forensic findings recorded.');
  else lines.push('| Severity | Rule | Location | Details |', '|---|---|---|---|', ...report.findings.map((f) => `| ${f.severity} | \`${f.rule}\` | \`${f.location}\` | ${f.message} |`));
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  const findings = Array.isArray(report.findings) ? report.findings : [];
  const rules = [...new Set(findings.map((f) => f.rule))].sort(cmpAscii).map((id) => ({ id, shortDescription: { text: id } }));
  return {
    version: '2.1.0',
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    runs: [{
      tool: { driver: { name: 'gatetest-forensic-bundle', informationUri: 'https://gatetest.io', rules } },
      results: findings.map((f) => ({ ruleId: f.rule, level: f.severity === 'BLOCKED' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.location || 'manifest' } } }] })),
    }],
  };
}

module.exports = { BUNDLE_SCHEMA, MAX_KEY_BYTES, MAX_BUNDLE_BYTES, buildForensicBundle, verifyForensicBundle, signDsse, verifyDsse, formatMarkdown, formatSarif, readFileNoFollow, writeFileAtomicNoFollow };
