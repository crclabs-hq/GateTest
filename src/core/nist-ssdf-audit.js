'use strict';

/**
 * Offline Zero-Egress NIST SP 800-218 SSDF Secure-Development Technical Evidence Auditor (not an attestation).
 * Deterministic SHA-256 digests, O_NOFOLLOW atomic I/O (no lstat-then-open race), four-state honesty, ssdfPractices[],
 * SARIF 2.1.0, Markdown, and Ed25519 DSSE v1 / in-toto Statement v1 signing & verification.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { isExcludedDirAt } = require('./walk-excludes');
const { standingFor } = require('./rule-standing');
const { LOCKFILE_NAMES } = require('./lockfile-names');
const PKG_VERSION = require('../../package.json').version;

const NIST_SSDF_PREDICATE_TYPE = 'https://gatetest.io/technical-evidence/nist-ssdf-audit/v1';
const DISCLAIMER = 'Technical evidence only. This is not an attestation, certification or assessment of legal or regulatory compliance.';
const NO_EVIDENCE_REASON = 'no evidence for this control found in the files read';
const MODULE_NAME = 'nistSsdf';
const FRAMEWORK_NAME = 'NIST SP 800-218 (SSDF v1.1)';
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const RDONLY_NF = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const WR_EXCL_NF = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);

const SSDF_PRACTICES = Object.freeze([
  Object.freeze({ practice: 'PO.1', group: 'PO', title: 'Define Security Requirements for Software Development', ruleId: 'ssdf-po-1-security-gates-disabled' }),
  Object.freeze({ practice: 'PS.1', group: 'PS', title: 'Protect All Forms of Code from Unauthorized Access and Tampering', ruleId: 'ssdf-ps-1-unprotected-source-integrity' }),
  Object.freeze({ practice: 'PW.4', group: 'PW', title: 'Reuse Existing, Well-Secured Software When Feasible Instead of Duplicating Functionality', ruleId: 'ssdf-pw-4-unpinned-external-artifact' }),
  Object.freeze({ practice: 'PW.7', group: 'PW', title: 'Review and/or Analyze Human-Readable Code to Identify Vulnerabilities and Verify Compliance with Security Requirements', ruleId: 'ssdf-pw-7-suppressed-ci-verification' }),
  Object.freeze({ practice: 'PW.8', group: 'PW', title: 'Test Executable Code to Identify Vulnerabilities and Verify Compliance with Security Requirements', ruleId: 'ssdf-pw-8-executable-tests-skipped' }),
  Object.freeze({ practice: 'RV.1', group: 'RV', title: 'Identify and Confirm Vulnerabilities on an Ongoing Basis', ruleId: 'ssdf-rv-1-vuln-triage-disabled' }),
]);

const SKIP_LOCKFILES = new Set(LOCKFILE_NAMES.map((name) => name.toLowerCase()));
const TARGET_EXT_RE = /\.(?:ya?ml|json|toml|sh|bash|zsh|dockerfile)$/i;
const TARGET_BASE_RE = /^(?:dockerfile|containerfile)(?:\..+)?$|^(?:makefile|jenkinsfile)$/i;

const PO1_GATE_DISABLED_RE = /(?:["']?(?:security[_-]?scan|securityScan|security[_-]?gates|securityGates)["']?\s*[:=]\s*["']?false\b|["']?(?:disable[_-]?security[_-]?checks|disableSecurityChecks|ssdf[_-]?waive[_-]?all|ssdfWaiveAll)["']?\s*[:=]\s*["']?true\b)/i;
const PS1_SOURCE_UNPROTECTED_RE = /(?:["']?(?:require[_-]?signed[_-]?(?:commits|tags)|requireSigned(?:Commits|Tags)|branch[_-]?protection|branchProtection)["']?\s*[:=]\s*["']?false\b|["']?(?:allow[_-]?force[_-]?pushes?|allowForcePushes?)["']?\s*[:=]\s*["']?true\b)/i;
const PW4_DOCKER_LATEST_RE = /^\s*FROM\s+(?:--platform=\S+\s+)?([^\s@]+:latest)(?:\s|$)/i;
const PW4_UNPINNED_USES_RE = /^\s*(?:-\s*)?uses\s*:\s*["']?([^"'\s#]+@(?:main|master))["']?(?:\s|$)/i;
const PW4_PIPE_TO_SHELL_RE = /\b(?:curl|wget)\b[^|;\n]*\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash)\b/i;
const PW7_SKIP_SAST_RE = /["']?(?:skip[_-]?sast|skipSast)["']?\s*[:=]\s*["']?true\b/i;
const PW8_SKIP_TESTS_RE = /["']?(?:skip[_-]?tests|skipTests)["']?\s*[:=]\s*["']?true\b/i;
const PW7_CONTINUE_ERR_RE = /["']?continue[_-]on[_-]error["']?\s*[:=]\s*["']?true\b/i;
const PW7_SEC_TEST_CTX_RE = /\b(?:test|tests|unit|integration|sast|dast|sca|sec|security|scan|audit|lint|verify|ssdf|sbom|vuln|codeql|semgrep|trivy|gatetest)\b/i;
const PO1_GATE_ON_RE = /["']?(?:security[_-]?scan|securityScan|security[_-]?gates|securityGates)["']?\s*[:=]\s*["']?true\b/i;
const PS1_SOURCE_ON_RE = /["']?(?:require[_-]?signed[_-]?(?:commits|tags)|requireSigned(?:Commits|Tags)|branch[_-]?protection|branchProtection)["']?\s*[:=]\s*["']?true\b|["']?(?:allow[_-]?force[_-]?pushes?|allowForcePushes?)["']?\s*[:=]\s*["']?false\b/i;
const PW4_PINNED_USES_RE = /^\s*(?:-\s*)?uses\s*:\s*["']?[^"'\s#@]+@[0-9a-f]{40}["']?(?:\s|$)/i;
const PW4_PINNED_FROM_RE = /^\s*FROM\s+(?:--platform=\S+\s+)?\S+@sha256:[0-9a-f]{64}(?:\s|$)/i;
const PW7_SAST_ON_RE = /(?:["']?(?:skip[_-]?sast|skipSast)["']?\s*[:=]\s*["']?false\b|\buses\s*:\s*["']?github\/codeql-action\/analyze@|\b(?:run|-)\s*:?\s*.*\b(?:semgrep|codeql)\b)/i;
const PW8_TESTS_ON_RE = /(?:["']?(?:skip[_-]?tests|skipTests)["']?\s*[:=]\s*["']?false\b|^\s*(?:-\s*)?run\s*:\s*.*\b(?:(?:npm|yarn|pnpm)\s+(?:run\s+)?test|pytest|go\s+test|cargo\s+test|mvn\s+(?:-\S+\s+)*test)\b)/i;
const RV1_ON_RE = /(?:["']?(?:vuln(?:erability)?[_-]?alerts|vulnAlerts)["']?\s*[:=]\s*["']?true\b|["']?(?:advisory[_-]?triage|advisoryTriage)["']?\s*[:=]\s*["']?(?:enabled|true|on)\b|^\s*-?\s*package-ecosystem\s*:)/i;
const RV1_ALERTS_OFF_RE = /["']?(?:vuln(?:erability)?[_-]?alerts|vulnAlerts)["']?\s*[:=]\s*["']?false\b/i;
const RV1_TRIAGE_WEAK_RE = /(?:["']?(?:advisory[_-]?triage|advisoryTriage)["']?\s*[:=]\s*["']?(?:disabled|false|off|none)\b|["']?(?:severity[_-]?threshold|severityThreshold)["']?\s*[:=]\s*["']?(?:none|off|disabled)\b)/i;

const sha256Hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
const closeQuiet = (fd) => { if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; /* error-ok: best-effort close */ } } };
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64'); return buf.toString('base64') === b64 ? buf : null;
};
const safeEqualText = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const isSsdfTargetFile = (name) => !SKIP_LOCKFILES.has(name.toLowerCase()) && (TARGET_EXT_RE.test(name) || TARGET_BASE_RE.test(name));

/** Atomically read a regular file with O_RDONLY | O_NOFOLLOW + fstatSync (a symlink fails the open with ELOOP; zero TOCTOU). */
function readRegularFileNoFollow(filePath, maxBytes = MAX_FILE_BYTES, rootPrefix = null) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'EINVAL', reason: 'invalid-path' };
  const resolved = path.resolve(filePath); let fd = null;
  try {
    fd = fs.openSync(resolved, RDONLY_NF);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOTFILE', reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, code: 'EFBIG', reason: 'file-too-large' };
    if (rootPrefix !== null && rootPrefix !== undefined) {
      if (typeof rootPrefix !== 'string' || !rootPrefix.trim() || rootPrefix.includes('\0')) return { ok: false, code: 'EACCES', reason: 'path-escape-refused' };
      const resolvedRoot = path.resolve(rootPrefix);
      let realRoot;
      try { realRoot = fs.realpathSync(resolvedRoot); } catch { return { ok: false, code: 'EACCES', reason: 'path-escape-refused' }; }
      const sepRoot = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
      const real = fs.realpathSync(resolved);
      if (!real.startsWith(sepRoot)) return { ok: false, code: 'EACCES', reason: 'path-escape-refused' };
      const rel = path.relative(resolvedRoot, resolved);
      const expected = (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) ? path.join(realRoot, rel) : resolved;
      if (real !== expected) return { ok: false, code: 'ELOOP', reason: 'symlink-refused' };
    }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) { const code = (err && err.code) || 'EIO'; return { ok: false, code, reason: (code === 'ELOOP' || code === 'EMLINK') ? 'symlink-refused' : `read-error:${code}` }; }
  finally { closeQuiet(fd); }
}

/** Atomically write a file via O_CREAT | O_EXCL | O_NOFOLLOW temp file + fsync + rename. */
function atomicWriteNoFollow(targetPath, content) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) return { ok: false, reason: 'Invalid output path' };
  const resolved = path.resolve(targetPath); const parentDir = path.dirname(resolved);
  let dirFd = null; let probeFd = null; let fd = null;
  try { fs.mkdirSync(parentDir, { recursive: true, mode: 0o755 }); dirFd = fs.openSync(parentDir, RDONLY_NF); if (!fs.fstatSync(dirFd).isDirectory()) return { ok: false, reason: `Parent path is not a directory: ${parentDir}` }; }
  catch (err) { return { ok: false, reason: err && err.code === 'ELOOP' ? `Refused symlinked parent dir: ${parentDir}` : `Cannot access parent dir: ${err.message}` }; }
  finally { closeQuiet(dirFd); }
  try { probeFd = fs.openSync(resolved, RDONLY_NF); if (!fs.fstatSync(probeFd).isFile()) return { ok: false, reason: `Refused non-regular output file: ${resolved}` }; }
  catch (err) { if (err && err.code === 'ELOOP') return { ok: false, reason: `Refused symlinked output file: ${resolved}` }; if (!err || err.code !== 'ENOENT') return { ok: false, reason: `Cannot inspect output file: ${err.message}` }; }
  finally { closeQuiet(probeFd); }
  const tmpPath = `${resolved}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try { fd = fs.openSync(tmpPath, WR_EXCL_NF, 0o644); fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); fs.closeSync(fd); fd = null; fs.renameSync(tmpPath, resolved); return { ok: true, path: resolved }; }
  catch (err) { closeQuiet(fd); try { fs.unlinkSync(tmpPath); } catch (e) { void e; /* error-ok: best-effort cleanup */ } return { ok: false, reason: `Atomic write failed: ${err.message}` }; }
}

function discoverSsdfFiles(rootDir) {
  const files = []; const notChecked = []; const resolved = path.resolve(rootDir); let fd = null;
  try { fd = fs.openSync(resolved, RDONLY_NF); if (!fs.fstatSync(fd).isDirectory()) return { ok: false, files, notChecked: [{ path: resolved, reason: 'not-a-directory' }] }; }
  catch (err) { return { ok: false, files, notChecked: [{ path: resolved, reason: err && err.code === 'ELOOP' ? 'symlink-refused' : `dir-error:${(err && err.code) || 'EIO'}` }] }; }
  finally { closeQuiet(fd); }
  const realRoot = fs.realpathSync(resolved); const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const walk = (curDir, depth) => {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch (err) { notChecked.push({ path: toPosix(path.relative(realRoot, curDir) || '.'), reason: `readdir-error:${(err && err.code) || 'EIO'}` }); return; }
    entries.sort((a, b) => cmpStr(a.name, b.name));
    const relCur = toPosix(path.relative(realRoot, curDir)); const ancestors = relCur ? relCur.split('/') : [];
    for (const entry of entries) {
      const full = path.join(curDir, entry.name); const rel = toPosix(path.relative(realRoot, full));
      if (entry.isSymbolicLink()) { notChecked.push({ path: rel, reason: 'symlink-refused' }); continue; }
      if (entry.isDirectory()) { if (!isExcludedDirAt(ancestors, entry.name)) walk(full, depth + 1); }
      else if (entry.isFile() && isSsdfTargetFile(entry.name)) files.push({ full, rel });
    }
  };
  walk(realRoot, 0);
  return { ok: true, realRoot, rootPrefix, files, notChecked };
}

function isContinueOnErrorInVerificationBlock(lines, idx, isJson) {
  if (isJson) return lines.slice(Math.max(0, idx - 6), Math.min(lines.length, idx + 7)).some((l) => PW7_SEC_TEST_CTX_RE.test(l));
  const curIndent = lines[idx].search(/\S/); let start = idx;
  for (let i = idx; i >= 0; i -= 1) {
    const t = lines[i].trim(); if (!t || t.startsWith('#')) continue;
    if ((lines[i].search(/\S/) < curIndent && (t.startsWith('- ') || t.endsWith(':'))) || (i === idx && t.startsWith('- '))) { start = i; break; }
  }
  const blockIndent = lines[start].search(/\S/); const blockLines = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const t = lines[i].trim(); if (!t || t.startsWith('#')) continue;
    if (lines[i].search(/\S/) <= blockIndent) break;
    blockLines.push(lines[i]);
  }
  return blockLines.some((l) => PW7_SEC_TEST_CTX_RE.test(l));
}

/** BLOCKED only for a rule with proven standing in the rule-standing ledger (none today); otherwise ADVISORY. */
function severityFor(ruleId, ledger) {
  const stamp = standingFor(ruleId, MODULE_NAME, ledger ? { ledger } : {});
  return stamp && stamp.state === 'proven' ? 'BLOCKED' : 'ADVISORY';
}

function evaluateSsdfFile(relPath, content, findings, evidence, ledger) {
  const isJson = relPath.toLowerCase().endsWith('.json'); const lines = content.split(/\r?\n/);
  const push = (ruleId, practice, cwe, line, message) => findings.push({ ruleId, practice, severity: severityFor(ruleId, ledger), cwe, file: relPath, line, message });
  const advise = (ruleId, practice, cwe, line, message) => findings.push({ ruleId, practice, severity: 'ADVISORY', cwe, file: relPath, line, message });
  const ok = (practice, line, signal) => evidence.push({ practice, file: relPath, line, signal });
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]; const trimmed = raw.trim(); const lineNo = i + 1;
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
    const code = isJson ? raw : raw.replace(/\s+#[^"']*$/, '');
    if (PO1_GATE_DISABLED_RE.test(code)) push('ssdf-po-1-security-gates-disabled', 'PO.1', 'CWE-693', lineNo, 'Security verification gate explicitly disabled or waived in configuration (NIST SSDF PO.1).');
    else if (PO1_GATE_ON_RE.test(code)) ok('PO.1', lineNo, 'security gate enabled');
    if (PS1_SOURCE_UNPROTECTED_RE.test(code)) push('ssdf-ps-1-unprotected-source-integrity', 'PS.1', 'CWE-345', lineNo, 'Source integrity control disabled (signed commits/tags, branch protection, or force-push guard) (NIST SSDF PS.1).');
    else if (PS1_SOURCE_ON_RE.test(code)) ok('PS.1', lineNo, 'source integrity control enabled');
    const mDocker = PW4_DOCKER_LATEST_RE.exec(code);
    if (mDocker) push('ssdf-pw-4-unpinned-external-artifact', 'PW.4', 'CWE-829', lineNo, `Unpinned floating container base image "${mDocker[1]}"; pin an immutable version or sha256 digest (NIST SSDF PW.4).`);
    else if (PW4_PINNED_FROM_RE.test(code)) ok('PW.4', lineNo, 'container base image pinned by sha256 digest');
    const mUses = PW4_UNPINNED_USES_RE.exec(code);
    if (mUses) push('ssdf-pw-4-unpinned-external-artifact', 'PW.4', 'CWE-829', lineNo, `Unpinned workflow reference "${mUses[1]}"; pin to a full commit SHA (NIST SSDF PW.4).`);
    else if (PW4_PINNED_USES_RE.test(code)) ok('PW.4', lineNo, 'workflow action pinned to a full commit SHA');
    if (PW4_PIPE_TO_SHELL_RE.test(code)) push('ssdf-pw-4-unpinned-external-artifact', 'PW.4', 'CWE-829', lineNo, 'Remote download piped directly to shell without checksum verification (NIST SSDF PW.4).');
    if (PW7_SKIP_SAST_RE.test(code)) push('ssdf-pw-7-suppressed-ci-verification', 'PW.7', 'CWE-755', lineNo, 'Static analysis verification explicitly skipped in CI/config (NIST SSDF PW.7).');
    else if (PW7_SAST_ON_RE.test(code)) ok('PW.7', lineNo, 'static analysis step configured');
    if (PW8_SKIP_TESTS_RE.test(code)) push('ssdf-pw-8-executable-tests-skipped', 'PW.8', 'CWE-755', lineNo, 'Automated tests explicitly skipped in CI/config (NIST SSDF PW.8).');
    else if (PW8_TESTS_ON_RE.test(code)) ok('PW.8', lineNo, 'automated test step configured');
    if (!PW7_SKIP_SAST_RE.test(code) && !PW8_SKIP_TESTS_RE.test(code) && PW7_CONTINUE_ERR_RE.test(code) && isContinueOnErrorInVerificationBlock(lines, i, isJson)) push('ssdf-pw-7-suppressed-ci-verification', 'PW.7', 'CWE-755', lineNo, 'Test or security verification step suppresses failures via continue-on-error: true (NIST SSDF PW.7/PW.8).');
    if (RV1_ALERTS_OFF_RE.test(code)) push('ssdf-rv-1-vuln-triage-disabled', 'RV.1', 'CWE-1104', lineNo, 'Vulnerability alerting explicitly disabled in security configuration (NIST SSDF RV.1).');
    else if (RV1_TRIAGE_WEAK_RE.test(code)) advise('ssdf-rv-1-vuln-triage-disabled', 'RV.1', 'CWE-1104', lineNo, 'Vulnerability advisory triage or severity threshold weakened/disabled (NIST SSDF RV.1).');
    else if (RV1_ON_RE.test(code)) ok('RV.1', lineNo, 'vulnerability alerting/triage or dependency-update config present');
  }
}

function buildSsdfPractices(findings, evidence) {
  return SSDF_PRACTICES.map((def) => {
    const matched = findings.filter((f) => f.practice === def.practice);
    const ev = evidence.filter((e) => e.practice === def.practice);
    const blocking = matched.filter((f) => f.severity === 'BLOCKED').length; const advisory = matched.filter((f) => f.severity === 'ADVISORY').length;
    const status = blocking > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : (ev.length > 0 ? 'PASSED' : 'NOT CHECKED'));
    const first = ev[0];
    return { ...def, status, evidenceCount: ev.length, findings: matched.length, blocking, advisory, ...(status === 'NOT CHECKED' ? { reason: NO_EVIDENCE_REASON } : {}), ...(first && status === 'PASSED' ? { evidenceAt: `${first.file}:${first.line}` } : {}) };
  });
}

function renderMarkdown(report) {
  const lines = [
    `# NIST SP 800-218 SSDF Technical Evidence Report: ${report.verdict}`,
    `> ${DISCLAIMER}`,
    ...(report.partial ? [`> PARTIAL: ${report.partial}`] : []),
    `- Framework: ${report.framework} | Files audited: ${report.inspectedFiles.length} | Blocking: ${report.counts.blocking} | Advisory: ${report.counts.advisory} | Not checked: ${report.notChecked.length}`,
    `- Evidence SHA-256: \`${report.evidenceDigestSha256}\``, '', '## SSDF practice evidence',
    ...report.ssdfPractices.map((p) => `- **${p.practice}**: **${p.status}** (evidence items: ${p.evidenceCount}, ${p.findings} finding${p.findings === 1 ? '' : 's'})${p.evidenceAt ? ` evidence at \`${p.evidenceAt}\`` : ''}${p.reason ? ` - ${p.reason}` : ''}`),
  ];
  if (report.findings.length > 0) lines.push('', '## Findings', ...report.findings.map((f) => `- **[${f.severity}]** \`${f.ruleId}\` (${f.practice}, ${f.cwe}) — \`${f.file}:${f.line}\`: ${f.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', ...report.notChecked.map((nc) => `- \`${nc.path}\` (${nc.reason})`));
  return `${lines.join('\n')}\n`;
}

function toSarif(report) {
  const rulesById = new Map();
  const results = (report.findings || []).map((f) => {
    const level = f.severity === 'BLOCKED' ? 'error' : 'warning';
    if (!rulesById.has(f.ruleId)) rulesById.set(f.ruleId, { id: f.ruleId, shortDescription: { text: `GateTest NIST SSDF ${f.practice} rule ${f.ruleId}` }, defaultConfiguration: { level }, properties: { practice: f.practice, cwe: f.cwe } });
    return { ruleId: f.ruleId, level, message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: toPosix(f.file) }, region: { startLine: f.line > 0 ? f.line : 1 } } }], properties: { severity: f.severity, practice: f.practice, cwe: f.cwe } };
  });
  return { $schema: SARIF_SCHEMA, version: '2.1.0', runs: [{ tool: { driver: { name: 'GateTest NIST SSDF Auditor', version: PKG_VERSION, informationUri: 'https://gatetest.io', rules: [...rulesById.entries()].sort((a, b) => cmpStr(a[0], b[0])).map(([, d]) => d) } }, results, properties: { disclaimer: DISCLAIMER, framework: report.framework, verdict: report.verdict, evidenceDigestSha256: report.evidenceDigestSha256, notCheckedCount: (report.notChecked || []).length } }] };
}

function signNistSsdfReport(report, privateKeyPem, keyId) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const derivedKeyId = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: report.subjectName || 'nist-ssdf-audit', digest: { sha256: report.evidenceDigestSha256 } }], predicateType: NIST_SSDF_PREDICATE_TYPE, predicate: { disclaimer: DISCLAIMER, framework: report.framework, verdict: report.verdict, exitCode: report.exitCode, evidenceDigestSha256: report.evidenceDigestSha256, reportDigestSha256: report.reportDigestSha256, filesAudited: report.inspectedFiles, ssdfPractices: report.ssdfPractices, findings: report.findings, notChecked: report.notChecked } }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || derivedKeyId, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyNistSsdfEnvelope(envelope, publicKeyPem, opts = {}) {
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
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== NIST_SSDF_PREDICATE_TYPE) return fail('Unexpected in-toto statement or predicateType');
  const pred = statement.predicate;
  if (!pred || !VALID_VERDICTS.has(pred.verdict) || !SHA256_HEX_RE.test(String(pred.evidenceDigestSha256 || '')) || !Array.isArray(pred.ssdfPractices)) return fail('Invalid NIST SSDF predicate');
  if (!safeEqualText(pred.reportDigestSha256, sha256Hex(canonicalJson({ verdict: pred.verdict, evidenceDigestSha256: pred.evidenceDigestSha256, ssdfPractices: pred.ssdfPractices, findings: pred.findings, notChecked: pred.notChecked })))) return fail('Predicate reportDigestSha256 mismatch');
  const hasBlocking = Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED');
  if (pred.verdict === 'PASSED' && (hasBlocking || !Array.isArray(pred.filesAudited) || pred.filesAudited.length === 0 || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0) || (Array.isArray(pred.ssdfPractices) && pred.ssdfPractices.some((p) => p.status !== 'PASSED')))) return fail('Predicate verdict contradicts findings/coverage');
  if (pred.disclaimer !== DISCLAIMER) return fail('Predicate is missing the technical-evidence disclaimer');
  if (pred.verdict === 'BLOCKED' && !hasBlocking) return fail('Predicate verdict contradicts findings/coverage');
  return { verified: true, ok: true, status: 'verified', keyId: matchedKeyId, verdict: pred.verdict, statement, reason: `Verified Ed25519 DSSE NIST SSDF technical-evidence report (keyid=${matchedKeyId}, verdict=${pred.verdict})` };
}

function auditNistSsdf(opts = {}) {
  const inspectedFiles = []; const findings = []; const evidence = []; const notChecked = []; const targets = [];
  let subjectName = 'nist-ssdf-audit';
  if (opts.dir) { subjectName = path.basename(path.resolve(opts.dir)) || subjectName; const disc = discoverSsdfFiles(opts.dir); notChecked.push(...disc.notChecked); for (const f of disc.files) targets.push({ full: f.full, rel: f.rel, rootPrefix: disc.rootPrefix }); }
  for (const fp of Array.isArray(opts.files) ? opts.files : []) { const resolved = path.resolve(fp); targets.push({ full: resolved, rel: toPosix(path.basename(resolved)), rootPrefix: null }); }
  if (!opts.dir && targets.length === 0) notChecked.push({ path: '.', reason: 'no-targets-provided' });
  const seen = new Set();
  for (const t of targets) {
    if (seen.has(t.full)) continue;
    seen.add(t.full);
    const r = readRegularFileNoFollow(t.full, MAX_FILE_BYTES, t.rootPrefix);
    if (!r.ok) { notChecked.push({ path: t.rel, reason: r.reason }); continue; }
    evaluateSsdfFile(t.rel, r.content, findings, evidence, opts.ledger);
    inspectedFiles.push({ path: t.rel, bytes: r.bytes, sha256: r.sha256 });
  }
  inspectedFiles.sort((a, b) => cmpStr(a.path, b.path));
  notChecked.sort((a, b) => cmpStr(a.path, b.path) || cmpStr(a.reason, b.reason));
  findings.sort((a, b) => cmpStr(a.file, b.file) || (a.line - b.line) || cmpStr(a.ruleId, b.ruleId));
  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length; const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const ssdfPractices = buildSsdfPractices(findings, evidence);
  const uncovered = ssdfPractices.filter((p) => p.status === 'NOT CHECKED').length;
  const partialReason = uncovered > 0 || notChecked.length > 0 ? `${uncovered} of ${ssdfPractices.length} practices NOT CHECKED, ${notChecked.length} file(s) not read` : null;
  const verdict = blocking > 0 ? 'BLOCKED' : (evidence.length === 0 && findings.length === 0 ? 'NOT CHECKED' : (advisory > 0 || partialReason ? 'ADVISORY' : 'PASSED'));
  const exitCode = verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0);
  const evidenceDigestSha256 = sha256Hex(canonicalJson({ files: inspectedFiles.map((f) => ({ path: f.path, sha256: f.sha256 })), notChecked }));
  const reportDigestSha256 = sha256Hex(canonicalJson({ verdict, evidenceDigestSha256, ssdfPractices, findings, notChecked }));
  const report = { schemaVersion: 1, disclaimer: DISCLAIMER, framework: FRAMEWORK_NAME, subjectName, verdict, exitCode, ...(partialReason && verdict !== 'NOT CHECKED' ? { partial: partialReason } : {}), evidence, evidenceDigestSha256, reportDigestSha256, counts: { blocking, advisory, notChecked: notChecked.length, filesAudited: inspectedFiles.length }, ssdfPractices, inspectedFiles, findings, notChecked };
  report.markdown = renderMarkdown(report);
  report.dsse = opts.privateKeyPem ? signNistSsdfReport(report, opts.privateKeyPem, opts.keyId) : null;
  return report;
}

module.exports = { DISCLAIMER, NIST_SSDF_PREDICATE_TYPE, FRAMEWORK_NAME, SSDF_PRACTICES, auditNistSsdf, toSarif, renderMarkdown, signNistSsdfReport, verifyNistSsdfEnvelope, readRegularFileNoFollow, atomicWriteNoFollow };
