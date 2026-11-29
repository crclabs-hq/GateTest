'use strict';

/**
 * Sovereign Offline Release-Readiness & Air-Gap Go/No-Go Approval Gate.
 * Evaluates SARIF 2.1.0, CycloneDX 1.x SBOM/AIBOM, Ed25519 DSSE v1 attestations,
 * and test/proof summaries against declarative criteria and issues an Ed25519 certificate.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const RELEASE_GATE_PREDICATE_TYPE = 'https://gatetest.io/schemas/release-readiness-gate/v1';
const SCHEMA_VERSION = '1.0.0';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;
const MAX_WALK_DEPTH = 5;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const VALID_DECISIONS = new Set(['GO', 'NO-GO', 'CONDITIONAL', 'NOT CHECKED']);
const DEFAULT_POLICY = Object.freeze({
  maxBlockingFindings: 0, requireSarif: true, requireSbom: true,
  forbiddenLicenses: Object.freeze(['AGPL-3.0-only', 'AGPL-3.0-or-later', 'SSPL-1.0']),
  minVerifiedAttestations: 1, requireAttestation: true, requireTestProof: true,
  minTestsPassed: 1, maxArtifactAgeHours: 72, enforceFreshness: false,
});
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const escMd = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const isContained = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
const gateRes = (id, status, severity, summary, details) => ({ id, status, severity, summary, details });
const closeSafe = (fd) => { if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd close */ } } };
const isSymlinkErr = (err) => Boolean(err && (err.code === 'ELOOP' || err.code === 'EMLINK'));
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
};
const safeEqualText = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length > 0
  && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
function parseEd25519Pub(pem) {
  const pubKey = crypto.createPublicKey(pem);
  if (pubKey.asymmetricKeyType !== 'ed25519') throw new Error(`expected ed25519, got ${pubKey.asymmetricKeyType}`);
  return { keyId: keyIdForPublicKey(pubKey), pubKey };
}
function verifyDsseWithKeys(env, payloadBuf, trustedKeys) {
  const pae = dssePae(env.payloadType, payloadBuf);
  for (const s of env.signatures) {
    const sigBuf = s && decodeStrictBase64(s.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    for (const tk of trustedKeys) {
      if (s.keyid && /^[0-9a-f]{64}$/i.test(s.keyid) && !safeEqualText(s.keyid.toLowerCase(), tk.keyId)) continue;
      try { if (crypto.verify(null, pae, tk.pubKey, sigBuf)) return s.keyid || tk.keyId; } catch { /* error-ok: try next trusted key */ }
    }
  }
  return null;
}

function readFileNoFollow(filePath, realRoot = null, maxBytes = MAX_ARTIFACT_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'INVALID_PATH', reason: 'invalid file path' };
  const resolved = path.resolve(filePath.trim());
  let fd = null;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_FILE', reason: 'not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'TOO_LARGE', reason: `exceeds ${maxBytes} byte cap` };
    const realFile = fs.realpathSync(resolved);
    if (realRoot && !isContained(realRoot, realFile)) return { ok: false, code: 'ESCAPE', reason: 'resolved path escapes release directory' };
    return { ok: true, buf: fs.readFileSync(fd), bytes: st.size, realPath: realFile };
  } catch (err) {
    return isSymlinkErr(err) ? { ok: false, code: 'SYMLINK', reason: 'symlink refused via O_NOFOLLOW' } : { ok: false, code: (err && err.code) || 'READ_ERR', reason: err ? (err.code || err.message) : 'read error' };
  } finally { closeSafe(fd); }
}
function writeFileAtomicNoFollow(targetPath, content) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) throw new Error('Invalid output file path');
  const resolved = path.resolve(targetPath.trim());
  const parentDir = path.dirname(resolved);
  fs.mkdirSync(parentDir, { recursive: true });
  let checkFd = null;
  try {
    checkFd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(checkFd).isFile()) throw new Error(`Refusing non-regular output target: ${resolved}`);
  } catch (err) {
    if (isSymlinkErr(err)) throw new Error(`Refusing symlink output target: ${resolved}`);
    if (err && err.code !== 'ENOENT') throw err;
  } finally { closeSafe(checkFd); }
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const tmpPath = path.join(parentDir, `.gt-rg-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
    for (let w = 0; w < buf.length;) w += fs.writeSync(fd, buf, w, buf.length - w);
    fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    closeSafe(fd);
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* error-ok: best-effort temp cleanup */ }
    throw err;
  }
  return { path: resolved, bytes: buf.length, sha256: sha256Hex(buf) };
}
function openReleaseDirNoFollow(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim() || dirPath.includes('\0')) return { ok: false, reason: 'Release directory path must be a non-empty string' };
  const resolved = path.resolve(dirPath.trim());
  let fd = null;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(fd).isDirectory()) return { ok: false, reason: `Release path is not a directory: ${resolved}` };
    return { ok: true, resolved, realPath: fs.realpathSync(resolved) };
  } catch (err) {
    return { ok: false, reason: isSymlinkErr(err) ? `Refusing symlink release directory: ${resolved}` : `Release directory unreadable (${(err && err.code) || 'ERROR'}): ${resolved}` };
  } finally { closeSafe(fd); }
}
function classifyArtifact(relPath) {
  const base = path.posix.basename(relPath);
  if (/\.(?:dsse|attestation)\.json$/i.test(base)) return 'dsse';
  if (/\.sarif(?:\.json)?$/i.test(base)) return 'sarif';
  if (/^(?:test-summary|goal-proof)\.json$/i.test(base)) return 'test-proof';
  return /(?:^|[-_.])(?:aibom|sbom|bom)(?:[-_.].*)?\.json$/i.test(base) ? 'sbom' : null;
}
function walkReleaseArtifacts(realRoot) {
  const artifacts = []; const refused = [];
  const visit = (absDir, relPrefix, depth) => {
    if (depth > MAX_WALK_DEPTH) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => cmpStr(a.name, b.name))) {
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = path.join(absDir, entry.name);
      if (entry.isSymbolicLink()) { refused.push({ relPath, reason: 'symlink refused' }); continue; }
      if (entry.isDirectory()) { visit(absPath, relPath, depth + 1); continue; }
      const kind = entry.isFile() ? classifyArtifact(relPath) : null;
      if (!kind) continue;
      const read = readFileNoFollow(absPath, realRoot);
      if (!read.ok) { refused.push({ relPath, reason: read.reason }); continue; }
      let parsed = null; let parseError = null;
      try { parsed = JSON.parse(read.buf.toString('utf8')); } catch (err) { parseError = err.message; }
      artifacts.push({ relPath, kind, bytes: read.bytes, sha256: sha256Hex(read.buf), parsed, parseError });
    }
  };
  visit(realRoot, '', 0);
  return { artifacts: artifacts.sort((a, b) => cmpStr(a.relPath, b.relPath)), refused };
}

function mergePolicy(custom) {
  const s = custom && typeof custom === 'object' && !Array.isArray(custom) ? custom : {};
  const bool = (k) => (typeof s[k] === 'boolean' ? s[k] : DEFAULT_POLICY[k]);
  const nonNegInt = (k) => (Number.isInteger(s[k]) && s[k] >= 0 ? s[k] : DEFAULT_POLICY[k]);
  return {
    maxBlockingFindings: nonNegInt('maxBlockingFindings'), requireSarif: bool('requireSarif'), requireSbom: bool('requireSbom'),
    forbiddenLicenses: Array.isArray(s.forbiddenLicenses) ? s.forbiddenLicenses.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : [...DEFAULT_POLICY.forbiddenLicenses],
    minVerifiedAttestations: nonNegInt('minVerifiedAttestations'), requireAttestation: bool('requireAttestation'),
    requireTestProof: bool('requireTestProof'), minTestsPassed: nonNegInt('minTestsPassed'),
    maxArtifactAgeHours: typeof s.maxArtifactAgeHours === 'number' && Number.isFinite(s.maxArtifactAgeHours) && s.maxArtifactAgeHours > 0 ? s.maxArtifactAgeHours : DEFAULT_POLICY.maxArtifactAgeHours,
    enforceFreshness: bool('enforceFreshness'),
  };
}
function evalSarifGate(files, policy) {
  const id = 'gate:sarif-blocking-findings';
  if (!files.length) return gateRes(id, 'NOT CHECKED', 'blocking', policy.requireSarif ? 'Required SARIF scan report missing (not checked)' : 'No SARIF scan report present', { files: 0, errorFindings: 0 });
  let errorFindings = 0; const malformed = [];
  for (const f of files) {
    if (f.parseError || !f.parsed || !Array.isArray(f.parsed.runs)) { malformed.push(f.relPath); continue; }
    for (const run of f.parsed.runs) {
      const levels = new Map(((run && run.tool && run.tool.driver && Array.isArray(run.tool.driver.rules)) ? run.tool.driver.rules : []).filter((r) => r && r.id && r.defaultConfiguration && r.defaultConfiguration.level).map((r) => [r.id, String(r.defaultConfiguration.level).toLowerCase()]));
      for (const res of (run && Array.isArray(run.results) ? run.results : [])) if (res && typeof res === 'object' && String(res.level || levels.get(res.ruleId) || 'warning').toLowerCase() === 'error') errorFindings += 1;
    }
  }
  if (malformed.length) return gateRes(id, 'BLOCKED', 'blocking', `Malformed SARIF report(s): ${malformed.join(', ')}`, { malformed, errorFindings });
  if (errorFindings > policy.maxBlockingFindings) return gateRes(id, 'BLOCKED', 'blocking', `Found ${errorFindings} blocking SARIF error(s) (max ${policy.maxBlockingFindings})`, { files: files.length, errorFindings });
  return gateRes(id, 'PASSED', 'blocking', `${files.length} SARIF report(s) clean (${errorFindings} error findings)`, { files: files.length, errorFindings });
}
function evalSbomGate(files, policy) {
  const id = 'gate:sbom-present-and-clean';
  if (!files.length) return gateRes(id, 'NOT CHECKED', 'blocking', policy.requireSbom ? 'Required CycloneDX SBOM missing (not checked)' : 'No CycloneDX SBOM present', { files: 0, components: 0, violations: [] });
  const forbidden = new Set(policy.forbiddenLicenses.map((x) => x.toLowerCase()));
  const malformed = []; const violations = []; let componentCount = 0;
  for (const f of files) {
    if (f.parseError || !f.parsed || f.parsed.bomFormat !== 'CycloneDX' || !Array.isArray(f.parsed.components)) { malformed.push(f.relPath); continue; }
    for (const comp of f.parsed.components) {
      if (!comp || typeof comp !== 'object') continue;
      componentCount += 1;
      for (const le of (Array.isArray(comp.licenses) ? comp.licenses : [])) {
        for (const lic of [le && le.license && le.license.id, le && le.license && le.license.name, ...(le && typeof le.expression === 'string' ? le.expression.split(/[\s()]+/) : [])].filter(Boolean)) {
          if (forbidden.has(String(lic).trim().toLowerCase())) violations.push({ file: f.relPath, component: comp.name || 'unknown', license: String(lic).trim() });
        }
      }
    }
  }
  if (malformed.length) return gateRes(id, 'BLOCKED', 'blocking', `Invalid CycloneDX SBOM file(s): ${malformed.join(', ')}`, { malformed, violations });
  if (violations.length) return gateRes(id, 'BLOCKED', 'blocking', `Forbidden license(s) detected in SBOM (${violations.length} violation(s))`, { files: files.length, components: componentCount, violations });
  return gateRes(id, 'PASSED', 'blocking', `${files.length} CycloneDX SBOM(s) validated (${componentCount} component(s), 0 forbidden licenses)`, { files: files.length, components: componentCount, violations: [] });
}
function evalDsseGate(files, policy, trustedPems) {
  const id = 'gate:dsse-attestation-verified';
  if (!trustedPems.length) return gateRes(id, 'NOT CHECKED', 'blocking', policy.requireAttestation ? 'Attestation verification required but no trusted public key supplied (not checked)' : 'No trusted Ed25519 public keys supplied; DSSE attestations not verified', { files: files.length, verified: 0 });
  let trustedKeys; try { trustedKeys = trustedPems.map(parseEd25519Pub); } catch (err) { return gateRes(id, 'BLOCKED', 'blocking', `Invalid trusted public key PEM: ${err.message}`, { verified: 0, invalid: [] }); }
  if (!files.length) return gateRes(id, 'NOT CHECKED', 'blocking', `No DSSE attestation files found (required >= ${policy.minVerifiedAttestations}; not checked)`, { verified: 0, invalid: [] });
  let verifiedCount = 0; const invalid = [];
  for (const f of files) {
    const env = f.parsed;
    const payloadBuf = env && typeof env.payloadType === 'string' && env.payloadType.length > 0 ? decodeStrictBase64(env.payload) : null;
    if (f.parseError || !payloadBuf || !Array.isArray(env.signatures) || !env.signatures.length) { invalid.push({ file: f.relPath, reason: f.parseError || 'malformed DSSE envelope' }); continue; }
    if (verifyDsseWithKeys(env, payloadBuf, trustedKeys)) verifiedCount += 1; else invalid.push({ file: f.relPath, reason: 'Ed25519 DSSE signature verification failed' });
  }
  if (invalid.length) return gateRes(id, 'BLOCKED', 'blocking', `Failed DSSE attestation verification on ${invalid.length} file(s)`, { verified: verifiedCount, invalid });
  if (verifiedCount < policy.minVerifiedAttestations) return gateRes(id, 'BLOCKED', 'blocking', `Only ${verifiedCount} verified DSSE attestation(s) (required >= ${policy.minVerifiedAttestations})`, { verified: verifiedCount, invalid });
  return gateRes(id, 'PASSED', 'blocking', `${verifiedCount} Ed25519 DSSE attestation(s) cryptographically verified`, { verified: verifiedCount, invalid: [] });
}
function evalTestProofGate(files, policy) {
  const id = 'gate:test-proof-passing';
  if (!files.length) return gateRes(id, 'NOT CHECKED', 'blocking', policy.requireTestProof ? 'Required test/proof summary missing (not checked)' : 'No test/proof summary present', { passed: 0, failed: 0 });
  let passedCount = 0; let failedCount = 0; const failures = [];
  for (const f of files) {
    const d = f.parsed;
    if (f.parseError || !d || typeof d !== 'object' || Array.isArray(d)) { failures.push(`${f.relPath}: malformed JSON`); continue; }
    const fNum = typeof d.failed === 'number' ? d.failed : (d.summary && typeof d.summary.failed === 'number' ? d.summary.failed : 0);
    const pNum = typeof d.passed === 'number' ? d.passed : (d.summary && typeof d.summary.passed === 'number' ? d.summary.passed : (Array.isArray(d.checks) ? d.checks.filter((c) => c && c.passed === true).length : 0));
    if (fNum > 0 || d.allPassed === false || d.ok === false || d.passed === false || (Array.isArray(d.checks) && d.checks.some((c) => c && c.passed === false))) failures.push(`${f.relPath}: failed=${fNum}`);
    passedCount += pNum; failedCount += fNum;
  }
  if (failures.length) return gateRes(id, 'BLOCKED', 'blocking', `Test/proof gate failed (${failures.join('; ')})`, { passed: passedCount, failed: failedCount, failures });
  if (passedCount < policy.minTestsPassed) return gateRes(id, 'BLOCKED', 'blocking', `Only ${passedCount} test(s) passed (required >= ${policy.minTestsPassed})`, { passed: passedCount, failed: failedCount });
  return gateRes(id, 'PASSED', 'blocking', `${passedCount} test/proof check(s) passed, 0 failed`, { passed: passedCount, failed: 0 });
}

function evalFreshnessGate(artifacts, policy, nowMs) {
  const id = 'gate:artifact-freshness'; const severity = policy.enforceFreshness ? 'blocking' : 'advisory';
  const stamps = [];
  const addTs = (file, val) => { if (typeof val === 'string' && val.trim()) stamps.push({ file, iso: val.trim(), ms: Date.parse(val.trim()) }); };
  for (const a of artifacts) {
    if (!a.parsed || typeof a.parsed !== 'object') continue;
    if (a.kind === 'sbom' && a.parsed.metadata) addTs(a.relPath, a.parsed.metadata.timestamp);
    if (a.kind === 'test-proof') addTs(a.relPath, a.parsed.timestamp || a.parsed.generatedAt || a.parsed.createdAt || a.parsed.completedAt);
    if (a.kind === 'sarif' && Array.isArray(a.parsed.runs)) {
      for (const r of a.parsed.runs) {
        if (r && r.properties) addTs(a.relPath, r.properties.timestamp);
        for (const inv of (r && Array.isArray(r.invocations) ? r.invocations : [])) addTs(a.relPath, inv && (inv.endTimeUtc || inv.startTimeUtc));
      }
    }
    if (a.kind === 'dsse') {
      const buf = decodeStrictBase64(a.parsed.payload);
      if (buf) { try { const p = JSON.parse(buf.toString('utf8')).predicate; if (p && typeof p === 'object') addTs(a.relPath, p.timestamp || p.generatedAt || p.issuedAt); } catch { /* error-ok: non-JSON DSSE payload */ } }
    }
  }
  if (!stamps.length) return gateRes(id, 'NOT CHECKED', severity, 'No ISO timestamps present inside release artifacts', { checked: 0, stale: [] });
  const maxAgeMs = policy.maxArtifactAgeHours * 3600000;
  const stale = stamps.filter((s) => !Number.isFinite(s.ms) || (nowMs - s.ms) > maxAgeMs).map((s) => ({ file: s.file, timestamp: s.iso, ageHours: Number.isFinite(s.ms) ? Math.round((nowMs - s.ms) / 3600000) : null }));
  if (stale.length) return gateRes(id, policy.enforceFreshness ? 'BLOCKED' : 'ADVISORY', severity, `${stale.length} artifact timestamp(s) stale (> ${policy.maxArtifactAgeHours}h) or invalid`, { checked: stamps.length, maxArtifactAgeHours: policy.maxArtifactAgeHours, stale });
  return gateRes(id, 'PASSED', severity, `${stamps.length} artifact timestamp(s) within ${policy.maxArtifactAgeHours}h freshness window`, { checked: stamps.length, maxArtifactAgeHours: policy.maxArtifactAgeHours, stale: [] });
}
function evaluateReleaseReadiness(releaseDir, options = {}) {
  const release = typeof options.release === 'string' && options.release.trim() ? options.release.trim() : 'unversioned';
  const policy = mergePolicy(options.policy);
  const nowIso = typeof options.nowIso === 'string' && options.nowIso.trim() ? options.nowIso.trim() : new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const mk = (verdict, decision, exitCode, reason, gates = [], arts = [], refused = [], digest = null) => ({
    schemaVersion: SCHEMA_VERSION, release, evaluatedAt: nowIso, verdict, decision, exitCode, reason, releaseDigestSha256: digest, policy, gates,
    artifacts: arts.map(({ relPath, kind, bytes, sha256 }) => ({ relPath, kind, bytes, sha256 })), refusedFiles: refused,
  });
  if (!Number.isFinite(nowMs)) return mk('NOT CHECKED', 'NOT CHECKED', 2, `Invalid ISO-8601 timestamp: ${nowIso}`);
  const dir = openReleaseDirNoFollow(releaseDir);
  if (!dir.ok) return mk('NOT CHECKED', 'NOT CHECKED', 2, dir.reason);
  const { artifacts, refused } = walkReleaseArtifacts(dir.realPath);
  if (!artifacts.length) return mk('NOT CHECKED', 'NOT CHECKED', 2, refused.length ? `No valid release artifacts audited (${refused.length} refused)` : 'Zero recognized release artifacts found', [], [], refused, null);
  const digest = sha256Hex(canonicalJson(artifacts.map((a) => [a.relPath, a.sha256])));
  const trustedPems = Array.isArray(options.trustedPublicKeysPem) ? options.trustedPublicKeysPem.filter((x) => typeof x === 'string' && x.trim()) : (typeof options.trustedPublicKeysPem === 'string' && options.trustedPublicKeysPem.trim() ? [options.trustedPublicKeysPem] : []);
  const gates = [evalSarifGate(artifacts.filter((a) => a.kind === 'sarif'), policy), evalSbomGate(artifacts.filter((a) => a.kind === 'sbom'), policy), evalDsseGate(artifacts.filter((a) => a.kind === 'dsse'), policy, trustedPems), evalTestProofGate(artifacts.filter((a) => a.kind === 'test-proof'), policy), evalFreshnessGate(artifacts, policy, nowMs)];
  const requiredIds = new Set([policy.requireSarif && 'gate:sarif-blocking-findings', policy.requireSbom && 'gate:sbom-present-and-clean', policy.requireAttestation && 'gate:dsse-attestation-verified', policy.requireTestProof && 'gate:test-proof-passing'].filter(Boolean));
  const blocked = gates.filter((g) => g.status === 'BLOCKED');
  const advisory = gates.filter((g) => g.status === 'ADVISORY');
  const passed = gates.filter((g) => g.status === 'PASSED');
  const unchecked = gates.filter((g) => requiredIds.has(g.id) && g.status !== 'PASSED');
  if (blocked.length) return mk('BLOCKED', 'NO-GO', 1, `${blocked.length} blocking release gate(s) failed`, gates, artifacts, refused, digest);
  if (unchecked.length) return mk('NOT CHECKED', 'NOT CHECKED', 2, `${unchecked.length} required release gate(s) not checked: ${unchecked.map((g) => g.id).join(', ')}`, gates, artifacts, refused, digest);
  if (!passed.length) return mk('NOT CHECKED', 'NOT CHECKED', 2, 'No release gates could be evaluated from provided inputs', gates, artifacts, refused, digest);
  if (advisory.length) return mk('ADVISORY', 'CONDITIONAL', 0, `${advisory.length} advisory release gate(s) warned`, gates, artifacts, refused, digest);
  return mk('PASSED', 'GO', 0, `All ${requiredIds.size} required release gate(s) passed across ${artifacts.length} artifact(s)`, gates, artifacts, refused, digest);
}
function renderMarkdown(report) {
  const lines = [
    `# Release Readiness Gate — ${escMd(report.release)}`, '',
    `- **Decision:** \`${escMd(report.decision)}\` | **Verdict:** \`${escMd(report.verdict)}\``,
    `- **Evaluated (UTC):** ${escMd(report.evaluatedAt)} | **Release Digest:** \`${escMd(report.releaseDigestSha256 || 'N/A')}\``,
    `- **Summary:** ${escMd(report.reason)}`, '', '## Gate Checklist', '', '| Gate | Status | Summary |', '| --- | --- | --- |',
    ...(report.gates || []).map((g) => `| \`${escMd(g.id)}\` | **${escMd(g.status)}** | ${escMd(g.summary)} |`),
    '', '## Audited Artifacts', '', '| Artifact | Kind | Bytes | SHA-256 |', '| --- | --- | ---: | --- |',
    ...((report.artifacts && report.artifacts.length) ? report.artifacts.map((a) => `| \`${escMd(a.relPath)}\` | ${escMd(a.kind)} | ${a.bytes} | \`${escMd(a.sha256)}\` |`) : ['| _None_ | - | 0 | - |']),
  ];
  if (report.refusedFiles && report.refusedFiles.length) lines.push('', '## Refused / Not Checked Files', '', ...report.refusedFiles.map((r) => `- \`${escMd(r.relPath)}\`: ${escMd(r.reason)}`));
  return `${lines.join('\n')}\n`;
}
function signReleaseCertificate(report, privateKeyPem, keyId = null) {
  if (!report || typeof report !== 'object' || !VALID_VERDICTS.has(report.verdict) || !VALID_DECISIONS.has(report.decision)) throw new TypeError('Valid release readiness report is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const effectiveKeyId = (typeof keyId === 'string' && keyId.trim()) ? keyId.trim() : keyIdForPublicKey(crypto.createPublicKey(privKey));
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, predicateType: RELEASE_GATE_PREDICATE_TYPE, predicate: report, subject: [{ name: report.release || 'unversioned', digest: { sha256: report.releaseDigestSha256 || sha256Hex(canonicalJson(report)) } }] };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: effectiveKeyId, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}
function verifyReleaseCertificate(envelope, publicKeyPem) {
  const bad = (reason, status = 'invalid') => ({ ok: false, status, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return bad('Certificate is not a DSSE object');
  if (!publicKeyPem) return bad('No trusted Ed25519 public key supplied', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return bad(`Unsupported payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return bad('Malformed DSSE envelope payload or signatures');
  let tk; try { tk = parseEd25519Pub(publicKeyPem); } catch (err) { return bad(`Invalid public key PEM: ${err.message}`); }
  const matchedKeyId = verifyDsseWithKeys(envelope, payloadBuf, [tk]);
  if (!matchedKeyId) return bad('Ed25519 DSSE signature verification failed');
  let statement; try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return bad(`Invalid JSON payload: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== RELEASE_GATE_PREDICATE_TYPE) return bad('Certificate payload is not a valid Release Readiness in-toto Statement v1');
  const report = statement.predicate;
  if (!report || !VALID_VERDICTS.has(report.verdict) || !VALID_DECISIONS.has(report.decision)) return bad('Certificate predicate missing valid verdict/decision');
  const subjDigest = Array.isArray(statement.subject) && statement.subject[0] && statement.subject[0].digest && statement.subject[0].digest.sha256;
  if (report.releaseDigestSha256 && subjDigest !== report.releaseDigestSha256) return bad('Certificate subject digest does not match report releaseDigestSha256');
  return { ok: true, status: 'verified', keyId: matchedKeyId, verdict: report.verdict, decision: report.decision, report, statement, reason: `Verified Ed25519 release approval certificate (${report.decision}/${report.verdict})` };
}
module.exports = { RELEASE_GATE_PREDICATE_TYPE, DEFAULT_POLICY, readFileNoFollow, writeFileAtomicNoFollow, evaluateReleaseReadiness, renderMarkdown, signReleaseCertificate, verifyReleaseCertificate };
