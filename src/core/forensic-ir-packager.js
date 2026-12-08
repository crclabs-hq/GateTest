'use strict';

/** Offline Forensic IR Playbook, Evidence Chain-of-Custody & Tamper-Evident Bundle Packager (Ed25519 DSSE v1). */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { canonicalJson, sha256Hex, safeHexEqual, decodeStrictBase64, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');
const { readRegularFileNoFollow } = require('./safe-fs');
const { writeFileAtomic, isWithinRealRoot } = require('./atomic-write');

const BUNDLE_SCHEMA = 'https://gatetest.io/schemas/forensic-custody-bundle/v1';
const MAX_EVIDENCE_BYTES = 32 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const EU_CRA_MAX_HOURS = 24;
const GDPR_MAX_HOURS = 72;
const DEFAULT_CONTAINMENT = Object.freeze([
  'Isolate affected workloads and preserve volatile forensic state offline',
  'Revoke compromised credentials, sessions, and signing keys',
  'Seal tamper-evident evidence bundle with Ed25519 chain-of-custody attestation',
]);

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const codedErr = (msg, code) => Object.assign(new Error(msg), { code });
const cmpAscii = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const normDarwin = (p) => (typeof p === 'string' && p.trim() && !p.includes('\0') ? ((r) => (process.platform === 'darwin' && /^\/(?:tmp|var|etc)(?:\/|$)/.test(r) ? `/private${r}` : r))(path.resolve(p)) : p);

const readFileNoFollow = (filePath, label = 'file', maxBytes = MAX_BUNDLE_BYTES, rootPrefix = null) => {
  const resolved = typeof filePath === 'string' && filePath.trim() && !filePath.includes('\0') ? path.resolve(filePath) : String(filePath);
  const r = readRegularFileNoFollow(normDarwin(filePath), maxBytes, rootPrefix === undefined || rootPrefix === null ? null : normDarwin(rootPrefix));
  if (r.ok) return { path: resolved, content: r.content };
  if (r.reason === 'symlink-refused') throw codedErr(`Symlink refused by O_NOFOLLOW for ${label}: ${resolved}`, 'ELOOP');
  if (r.reason === 'not-regular-file') throw codedErr(`${label} must be a regular file: ${resolved}`, 'EINVAL');
  if (r.reason === 'file-too-large') throw codedErr(`${label} exceeds limit (${r.size} > ${maxBytes}B)`, 'EFBIG');
  if (r.reason === 'path-escape-refused') throw codedErr(`${label} escapes root directory: ${resolved}`, 'EACCES');
  throw codedErr(`Failed to read ${label} (${r.code || 'EIO'}): ${resolved}`, r.code || 'EIO');
};

const writeFileAtomicNoFollow = (destPath, content, labelOrOpts = 'output') => {
  const o = labelOrOpts && typeof labelOrOpts === 'object' ? labelOrOpts : { label: typeof labelOrOpts === 'string' && labelOrOpts.trim() ? labelOrOpts : 'output' };
  const rootOpt = {};
  for (const k of ['realRoot', 'rootReal', 'rootDir']) if (Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined) { rootOpt.realRoot = o[k]; break; }
  return writeFileAtomic(destPath, content, {
    mode: o.mode !== undefined ? o.mode : 0o644, dirMode: o.dirMode !== undefined ? o.dirMode : 0o755,
    ensureDir: o.ensureDir !== undefined ? o.ensureDir : true, label: o.label || 'output', ...rootOpt,
  });
};

function hashFileNoFollow(filePath, maxBytes = MAX_EVIDENCE_BYTES, rootPrefix = null) {
  const r = readRegularFileNoFollow(normDarwin(filePath), maxBytes, rootPrefix === undefined || rootPrefix === null ? null : normDarwin(rootPrefix));
  if (r.ok) return { sha256: sha256Hex(r.buffer), bytes: r.bytes };
  if (r.reason === 'symlink-refused') throw codedErr(`Symlink refused by O_NOFOLLOW for evidence: ${filePath}`, 'ELOOP');
  if (r.reason === 'not-regular-file') throw codedErr(`Not a regular file: ${filePath}`, 'EINVAL');
  if (r.reason === 'file-too-large') throw codedErr(`File exceeds limit (${r.size} > ${maxBytes}B)`, 'EFBIG');
  throw codedErr(`Failed to read evidence (${r.code || 'EIO'}): ${filePath}`, r.code || 'EIO');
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
        if (isWithinRealRoot(rootReal, realChild)) walk(realChild, [...ancestors, e.name]);
      } else if (e.isFile()) {
        const realFile = fs.realpathSync(full);
        if (!isWithinRealRoot(rootReal, realFile)) continue;
        const d = hashFileNoFollow(realFile, MAX_EVIDENCE_BYTES, rootReal);
        artifacts.push({ path: path.relative(rootReal, realFile).split(path.sep).join('/'), sha256: d.sha256, bytes: d.bytes });
      }
    }
  };
  walk(rootReal, []);
  artifacts.sort((a, b) => cmpAscii(a.path, b.path));
  return { rootReal, artifacts };
}

const computeRootDigest = (arts) => sha256Hex(canonicalJson(
  arts.map((a) => ({ path: String(a.path), sha256: String(a.sha256), bytes: Number(a.bytes) })).sort((a, b) => cmpAscii(a.path, b.path))
));

const signDsse = (manifest, privateKeyPem, opts = {}) => ({
  ...signDsseStatement(manifest, privateKeyPem, {
    predicateType: BUNDLE_SCHEMA,
    buildSubjects: (m) => [{ name: String(m.incidentId || 'forensic-bundle'), digest: { sha256: m.bundleRootDigest || sha256Hex(canonicalJson(m)) } }],
  }),
  issuedAt: opts.issuedAt || manifest.collectedAt || null,
});

const verifyDsse = (envelope, publicKeyPem) => {
  const res = verifyDsseStatement(envelope, publicKeyPem, { predicateType: BUNDLE_SCHEMA });
  if (!res.ok) return { ...res, keyId: null, statement: null, manifest: null };
  return { ...res, manifest: res.predicate, reason: `Verified Ed25519 DSSE forensic custody bundle (keyid=${res.keyId})` };
};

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
    if (!safeHexEqual(manifest.bundleRootDigest, expectedRoot)) findings.push({ rule: 'data-integrity:forensic-digest-mismatch', severity: 'BLOCKED', location: 'manifest:bundleRootDigest', message: `Bundle root digest mismatch (expected ${expectedRoot}).` });
    for (const art of manifest.artifacts) {
      const rel = isObj(art) && typeof art.path === 'string' ? art.path : '';
      const targetAbs = rel && !path.isAbsolute(rel) && !rel.split('/').includes('..') ? path.resolve(rootReal, rel) : null;
      if (!targetAbs || !isWithinRealRoot(rootReal, targetAbs)) {
        findings.push({ rule: 'data-integrity:forensic-digest-mismatch', severity: 'BLOCKED', location: rel || 'artifact', message: `Unsafe artifact path "${rel}".` });
        continue;
      }
      checkedArtifacts += 1;
      let actual;
      try { actual = hashFileNoFollow(targetAbs, MAX_EVIDENCE_BYTES, rootReal); } catch (err) {
        findings.push({ rule: 'data-integrity:forensic-digest-mismatch', severity: 'BLOCKED', location: rel, message: `Evidence artifact missing or unreadable (${err.code || err.message}): "${rel}".` });
        continue;
      }
      if (!safeHexEqual(actual.sha256, art.sha256) || actual.bytes !== art.bytes) {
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
