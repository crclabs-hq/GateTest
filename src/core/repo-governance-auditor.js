'use strict';

/** Offline Sovereign Repository Governance, CODEOWNERS, Branch-Protection & Binary-Artifacts Auditor. */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const PKG_VERSION = require('../../package.json').version;
const { isExcludedDirAt } = require('./walk-excludes');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { readRegularFileNoFollow } = require('./safe-fs');
const REPO_GOV_PREDICATE_TYPE = 'https://gatetest.io/schemas/repo-governance-audit/v1';
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const TOOL_INFO_URI = 'https://gatetest.io';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const BINARY_EXTS = new Set(['.exe', '.dll', '.so', '.dylib', '.jar', '.class', '.whl', '.pyc', '.zip', '.tgz']);
const CODEOWNERS_PATHS = Object.freeze(['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS']);
const SECURITY_POLICY_PATHS = Object.freeze(['SECURITY.md', '.github/SECURITY.md']);
const OWNER_TOKEN_RE = /^(?:@[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?|[^\s@]+@[^\s@]+\.[^\s@]+)$/;
const INSECURE_SUBMODULE_RE = /^(?:http|git):\/\//i;
const CONTROLS = Object.freeze(['SOC2-CC8.1', 'ISO27001-A.8.32', 'OpenSSF-Scorecard']);
const RULE_META = Object.freeze({
  'security:repo-committed-binary-artifact': { cwe: 'CWE-494', title: 'Committed binary or archive artifact', remediation: 'Remove compiled binaries/archives from git and publish signed release artifacts.' },
  'security:repo-insecure-gitmodules-url': { cwe: 'CWE-319', title: 'Cleartext submodule URL in .gitmodules', remediation: 'Use authenticated HTTPS or SSH URLs for all git submodules.' },
  'security:repo-weak-branch-protection': { cwe: 'CWE-284', title: 'Weak branch protection policy', remediation: 'Disable force-pushes/deletions, require >=1 review, status checks, and signed commits when mandated.' },
  'security:repo-missing-codeowners': { cwe: 'CWE-284', title: 'Missing or empty CODEOWNERS policy', remediation: 'Add CODEOWNERS (or .github/CODEOWNERS) with at least one valid owner rule.' },
  'security:repo-missing-security-policy': { cwe: 'CWE-1059', title: 'Missing vulnerability disclosure policy', remediation: 'Add SECURITY.md (or .github/SECURITY.md) describing vulnerability reporting.' },
});
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const cmpAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isBinaryArtifactName = (name) => { const l = String(name || '').toLowerCase(); return l.endsWith('.tar.gz') || BINARY_EXTS.has(path.extname(l)); };
const isInsideRoot = (root, target) => { if (target === root) return true; const r = path.relative(root, target); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };
const safeHexEqual = (a, b) => { if (typeof a !== 'string' || typeof b !== 'string') return false; const ba = Buffer.from(a, 'utf8'); const bb = Buffer.from(b, 'utf8'); return ba.length === bb.length && crypto.timingSafeEqual(ba, bb); };
const decodeStrictBase64 = (b64) => { if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null; const buf = Buffer.from(b64, 'base64'); return buf.toString('base64') === b64 ? buf : null; };
const closeQuiet = (fd) => { if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* error-ok: fd cleanup */ void e; } } };

function readRegularNoFollow(filePath, opts = {}) {
  const maxBytes = typeof opts.maxBytes === 'number' ? opts.maxBytes : 2 * 1024 * 1024;
  const res = readRegularFileNoFollow(filePath, maxBytes, opts.canonicalRoot === undefined ? null : opts.canonicalRoot);
  if (!res.ok) {
    if (res.reason === 'file-too-large') return { ok: false, reason: `exceeds-${maxBytes}-bytes`, size: res.size };
    if (res.reason === 'path-escape-refused') return { ok: false, reason: 'realpath-escape' };
    if (res.reason === 'not-found') return { ok: false, reason: 'ENOENT' };
    return { ok: false, reason: res.reason === 'symlink-refused' || res.reason === 'not-regular-file' ? res.reason : (res.code || 'read-error') };
  }
  return { ok: true, buf: res.buffer, content: res.content, bytes: res.bytes, sha256: sha256Hex(res.buffer) };
}

function writeAtomicNoFollow(filePath, content) {
  const abs = path.resolve(filePath); fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`; let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
    if (!fs.fstatSync(fd).isFile()) throw Object.assign(new Error(`Refused non-regular output: ${filePath}`), { code: 'EINVAL' });
    fs.writeFileSync(fd, content, 'utf8'); fs.closeSync(fd); fd = null; fs.renameSync(tmp, abs);
  } catch (err) {
    closeQuiet(fd);
    try { fs.unlinkSync(tmp); } catch (e) { /* error-ok: tmp cleanup */ void e; }
    throw err;
  }
}

function openDirNoFollow(targetDir) {
  let fd = null;
  try {
    const resolved = path.resolve(targetDir);
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(fd).isDirectory()) return { ok: false, reason: 'not-a-directory' };
    return { ok: true, realRoot: fs.realpathSync(resolved) };
  } catch (err) {
    const code = err && err.code ? err.code : 'unreadable-directory';
    return { ok: false, reason: code === 'ELOOP' ? 'symlink-refused' : code };
  } finally { closeQuiet(fd); }
}

function makeFinding(ruleId, verdict, file, line, message) {
  const meta = RULE_META[ruleId] || { cwe: 'CWE-284', title: ruleId, remediation: null };
  return { ruleId, verdict, severity: verdict === 'BLOCKED' ? 'error' : 'warning', cwe: meta.cwe, controls: [...CONTROLS], file, line: Number.isInteger(line) && line > 0 ? line : 1, message, remediation: meta.remediation };
}

function scanGitmodules(content, relPath) {
  const hits = []; const lines = String(content || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (!t || t.startsWith('#') || t.startsWith(';')) continue;
    const m = /^url\s*=\s*(.+)$/i.exec(t);
    if (!m) continue;
    const rawUrl = m[1].split(/\s+#/)[0].trim().replace(/^['"]|['"]$/g, '');
    if (INSECURE_SUBMODULE_RE.test(rawUrl)) hits.push(makeFinding('security:repo-insecure-gitmodules-url', 'BLOCKED', relPath, i + 1, `Insecure cleartext submodule URL "${rawUrl}"`));
  }
  return hits;
}

function countValidCodeownersRules(content) {
  let validCount = 0;
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || /^\^?\[.+\]/.test(line)) continue;
    const tokens = line.split(/\s+/); const owners = [];
    for (let i = 1; i < tokens.length && !tokens[i].startsWith('#'); i += 1) owners.push(tokens[i]);
    if (owners.some((tok) => OWNER_TOKEN_RE.test(tok))) validCount += 1;
  }
  return validCount;
}

function evaluateBranchProtection(policy, policyFile, requireSignedCommits) {
  const hits = []; const on = (v) => v === true || (Boolean(v) && typeof v === 'object' && v.enabled === true);
  if (on(policy.allow_force_pushes)) hits.push(makeFinding('security:repo-weak-branch-protection', 'BLOCKED', policyFile, 1, 'Branch protection allows force pushes (allow_force_pushes enabled)'));
  if (on(policy.allow_deletions)) hits.push(makeFinding('security:repo-weak-branch-protection', 'BLOCKED', policyFile, 1, 'Branch protection allows branch deletions (allow_deletions enabled)'));
  const nested = policy.required_pull_request_reviews && typeof policy.required_pull_request_reviews === 'object' ? policy.required_pull_request_reviews.required_approving_review_count : undefined;
  const reviews = typeof policy.required_approving_review_count === 'number' ? policy.required_approving_review_count : (typeof nested === 'number' ? nested : 0);
  if (!Number.isFinite(reviews) || reviews < 1) hits.push(makeFinding('security:repo-weak-branch-protection', 'BLOCKED', policyFile, 1, `Branch protection requires fewer than 1 approving review (found ${reviews})`));
  const rsc = policy.required_status_checks;
  const hasChecks = rsc === true || (Array.isArray(rsc) && rsc.length > 0) || (
    Boolean(rsc) && typeof rsc === 'object' && !Array.isArray(rsc) && (
      (Array.isArray(rsc.contexts) && rsc.contexts.length > 0) || (Array.isArray(rsc.checks) && rsc.checks.length > 0)
      || (!Array.isArray(rsc.contexts) && !Array.isArray(rsc.checks) && (rsc.strict === true || rsc.enabled === true))
    )
  );
  if (!hasChecks) hits.push(makeFinding('security:repo-weak-branch-protection', 'BLOCKED', policyFile, 1, 'Branch protection is missing required_status_checks'));
  if (requireSignedCommits && !on(policy.required_signatures)) hits.push(makeFinding('security:repo-weak-branch-protection', 'BLOCKED', policyFile, 1, 'Branch protection does not enforce required_signatures for signed commits'));
  return hits;
}

function toSarif(report) {
  const findings = Array.isArray(report && report.findings) ? report.findings : [];
  const rulesById = new Map(); const results = [];
  for (const f of findings) {
    const level = f.verdict === 'BLOCKED' ? 'error' : 'warning';
    const meta = RULE_META[f.ruleId] || { cwe: f.cwe || null, title: f.ruleId, remediation: f.remediation || null };
    if (!rulesById.has(f.ruleId)) {
      rulesById.set(f.ruleId, { id: f.ruleId, shortDescription: { text: meta.title }, defaultConfiguration: { level }, ...(meta.remediation ? { help: { text: meta.remediation } } : {}), properties: { cwe: meta.cwe, controls: f.controls || [...CONTROLS] } });
    } else if (level === 'error') rulesById.get(f.ruleId).defaultConfiguration.level = 'error';
    results.push({ ruleId: f.ruleId, level, message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: String(f.file || '').replace(/\\/g, '/') }, region: { startLine: f.line || 1 } } }] });
  }
  const rules = [...rulesById.entries()].sort((a, b) => cmpAsc(a[0], b[0])).map(([, d]) => d);
  return { $schema: SARIF_SCHEMA, version: '2.1.0', runs: [{ tool: { driver: { name: 'GateTest Repo Governance', version: PKG_VERSION, informationUri: TOOL_INFO_URI, rules } }, results, properties: { verdict: (report && report.verdict) || 'NOT CHECKED', governanceDigestSha256: (report && report.governanceDigestSha256) || null } }] };
}

function renderMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# Sovereign Repository Governance Audit', '', `- **Verdict:** \`${report.verdict}\``,
    `- **Files Audited:** ${s.filesAudited} (Blocked: ${s.blocked}, Advisory: ${s.advisory}, Not Checked: ${s.notChecked})`,
    `- **Governance Digest (SHA-256):** \`${report.governanceDigestSha256}\``, ...(report.reason ? [`- **Reason:** ${report.reason}`] : []),
  ];
  if (report.findings.length > 0) lines.push('', '## Findings', '', ...report.findings.map((f) => `- **[${f.verdict}]** \`${f.ruleId}\` at \`${f.file}:${f.line}\` (${f.cwe}): ${f.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', '', ...report.notChecked.map((n) => `- \`${n.file}\`: ${n.reason}`));
  return `${lines.join('\n')}\n`;
}

function signRepoGovernanceReport(report, privateKeyPem, opts = {}) {
  if (!report || typeof report !== 'object' || !privateKeyPem) throw new TypeError('report object and Ed25519 privateKeyPem are required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const subjectName = String(opts.subjectName || (report.rootDir ? path.basename(report.rootDir) : 'repository') || 'repository');
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: subjectName, digest: { sha256: report.governanceDigestSha256 } }], predicateType: REPO_GOV_PREDICATE_TYPE, predicate: { issuedAt: opts.issuedAt || null, verdict: report.verdict, governanceDigestSha256: report.governanceDigestSha256, summary: report.summary, controls: [...CONTROLS], notChecked: report.notChecked, findings: report.findings } };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyRepoGovernanceEnvelope(envelope, publicKeyPem) {
  const fail = (reason, status = 'invalid') => ({ verified: false, ok: false, status, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Trusted Ed25519 public key PEM is required', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope missing valid base64 payload or signatures');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const matching = envelope.signatures.filter((s) => s && typeof s === 'object' && safeHexEqual(s.keyid, expectedKeyId));
  if (matching.length === 0) return fail(`No signature matches trusted key "${expectedKeyId}"`);
  const pae = dssePae(envelope.payloadType, payloadBuf); let sigOk = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pubKey, sigBuf)) { sigOk = true; break; } } catch (err) { return fail(`Ed25519 verification error: ${err.message}`); }
  }
  if (!sigOk) return fail('DSSE Ed25519 signature verification failed');
  let st;
  try { st = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid JSON payload: ${err.message}`); }
  const sub = st && Array.isArray(st.subject) ? st.subject[0] : null; const pred = st && st.predicate;
  if (!st || st._type !== IN_TOTO_STATEMENT_TYPE || st.predicateType !== REPO_GOV_PREDICATE_TYPE || !sub || !sub.digest || !pred || !VALID_VERDICTS.has(pred.verdict) || !safeHexEqual(sub.digest.sha256, pred.governanceDigestSha256)) return fail('Statement type, predicateType, digest, or verdict validation failed');
  if (pred.verdict === 'PASSED' && (!pred.summary || pred.summary.filesAudited < 1 || pred.summary.blocked > 0 || pred.summary.advisory > 0)) return fail('Honesty violation: PASSED verdict requires audited files and zero findings');
  return { verified: true, ok: true, status: 'verified', keyId: expectedKeyId, verdict: pred.verdict, governanceDigestSha256: pred.governanceDigestSha256, statement: st, reason: `Verified repo governance envelope (keyid=${expectedKeyId}, verdict=${pred.verdict})` };
}
function loadBranchProtection(canonicalRoot, opts) {
  if (opts.branchProtection && typeof opts.branchProtection === 'object' && !Array.isArray(opts.branchProtection)) return { status: 'loaded', file: 'branch-protection.json', policy: opts.branchProtection, digest: sha256Hex(canonicalJson(opts.branchProtection)) };
  const explicit = typeof opts.branchProtectionPath === 'string' && opts.branchProtectionPath.trim() !== '';
  const target = explicit ? path.resolve(opts.branchProtectionPath) : path.join(canonicalRoot, '.gatetest', 'branch-protection.json');
  const read = readRegularNoFollow(target, explicit ? {} : { canonicalRoot });
  if (!read.ok) return !explicit && (read.reason === 'ENOENT' || read.reason === 'ENOTDIR') ? { status: 'absent' } : { status: 'error', file: explicit ? opts.branchProtectionPath : '.gatetest/branch-protection.json', reason: read.reason };
  try {
    const parsed = JSON.parse(read.content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'error', file: target, reason: 'invalid-branch-protection-object' };
    return { status: 'loaded', file: explicit ? path.basename(target) : '.gatetest/branch-protection.json', policy: parsed, digest: read.sha256 };
  } catch (err) { return { status: 'error', file: explicit ? path.basename(target) : '.gatetest/branch-protection.json', reason: `invalid-json:${err.message}` }; }
}
function finalizeReport({ rootDir, verdict, reason, strict, requireSignedCommits, fileDigests, branchProtectionDigest, notChecked, findings, opts }) {
  const rank = (v) => (v === 'BLOCKED' ? 0 : 1);
  findings.sort((a, b) => rank(a.verdict) - rank(b.verdict) || cmpAsc(a.ruleId, b.ruleId) || cmpAsc(a.file, b.file) || (a.line - b.line) || cmpAsc(a.message, b.message));
  notChecked.sort((a, b) => cmpAsc(a.file, b.file) || cmpAsc(a.reason, b.reason));
  fileDigests.sort((a, b) => cmpAsc(a.file, b.file));
  const blocked = findings.filter((f) => f.verdict === 'BLOCKED').length; const advisory = findings.filter((f) => f.verdict === 'ADVISORY').length;
  const summary = { filesAudited: fileDigests.length, blocked, advisory, notChecked: notChecked.length, findingsCount: findings.length };
  const governanceDigestSha256 = sha256Hex(canonicalJson({ verdict, strict, requireSignedCommits, fileDigests, branchProtectionDigest, findings }));
  const report = { predicateType: REPO_GOV_PREDICATE_TYPE, verdict, exitCode: verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0), ok: verdict === 'PASSED', reason: reason || null, rootDir, governanceDigestSha256, summary, notChecked, findings };
  report.markdown = renderMarkdown(report);
  if (opts && opts.privateKeyPem) report.dsse = signRepoGovernanceReport(report, opts.privateKeyPem, opts);
  return report;
}

function auditRepoGovernance(targetDir, opts = {}) {
  const strict = opts.strict === true; const requireSignedCommits = opts.requireSignedCommits === true;
  const maxFileBytes = Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0 ? opts.maxFileBytes : 2 * 1024 * 1024;
  const maxFiles = Number.isFinite(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : 10000;
  const maxDepth = Number.isFinite(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : 25;
  const fileDigests = []; const notChecked = []; const findings = [];
  const abort = (reason, rootDir = null) => finalizeReport({ rootDir, verdict: 'NOT CHECKED', reason, strict, requireSignedCommits, fileDigests, branchProtectionDigest: null, notChecked, findings, opts });
  if (typeof targetDir !== 'string' || !targetDir.trim()) return abort('targetDir must be a non-empty string');
  const opened = openDirNoFollow(targetDir);
  if (!opened.ok) return abort(opened.reason);
  const canonicalRoot = opened.realRoot;
  const bp = loadBranchProtection(canonicalRoot, opts);
  if (bp.status === 'error') { notChecked.push({ file: bp.file, reason: bp.reason }); return abort(`branch-protection:${bp.reason}`, canonicalRoot); }
  const specialFiles = new Map(); const visited = new Set([canonicalRoot]);
  const queue = [{ dir: canonicalRoot, ancestors: [], depth: 0 }];
  while (queue.length > 0 && fileDigests.length < maxFiles) {
    const { dir, ancestors, depth } = queue.shift(); const relDir = ancestors.join('/') || '.';
    if (depth > maxDepth) { notChecked.push({ file: relDir, reason: 'max-depth' }); continue; }
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { notChecked.push({ file: relDir, reason: (err && err.code) || 'readdir-error' }); continue; }
    entries.sort((a, b) => cmpAsc(a.name, b.name));
    for (const entry of entries) {
      if (fileDigests.length >= maxFiles) break;
      const fullPath = path.join(dir, entry.name); const relPath = ancestors.length > 0 ? `${ancestors.join('/')}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { notChecked.push({ file: relPath, reason: 'symlink-refused' }); continue; }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(ancestors, entry.name)) continue;
        let realSub;
        try { realSub = fs.realpathSync(fullPath); } catch (err) { notChecked.push({ file: relPath, reason: (err && err.code) || 'realpath-error' }); continue; }
        if (!isInsideRoot(canonicalRoot, realSub)) { notChecked.push({ file: relPath, reason: 'realpath-escape' }); continue; }
        if (!visited.has(realSub)) { visited.add(realSub); queue.push({ dir: realSub, ancestors: [...ancestors, entry.name], depth: depth + 1 }); }
        continue;
      }
      if (!entry.isFile()) continue;
      const read = readRegularNoFollow(fullPath, { canonicalRoot, maxBytes: maxFileBytes });
      if (isBinaryArtifactName(entry.name)) {
        fileDigests.push({ file: relPath, sha256: read.ok ? read.sha256 : sha256Hex(`oversized-binary:${relPath}:${read.size || 0}`) });
        findings.push(makeFinding('security:repo-committed-binary-artifact', 'BLOCKED', relPath, 1, `Committed binary/archive artifact "${relPath}"`));
        continue;
      }
      if (!read.ok) { notChecked.push({ file: relPath, reason: read.reason }); continue; }
      fileDigests.push({ file: relPath, sha256: read.sha256 });
      if (relPath === '.gitmodules') findings.push(...scanGitmodules(read.content, relPath));
      if (CODEOWNERS_PATHS.includes(relPath) || SECURITY_POLICY_PATHS.includes(relPath)) specialFiles.set(relPath, read.content);
    }
  }
  if (fileDigests.length === 0) return abort(notChecked.length > 0 ? 'no-readable-files-audited' : 'empty-directory', canonicalRoot);
  if (bp.status === 'loaded') findings.push(...evaluateBranchProtection(bp.policy, bp.file, requireSignedCommits));
  const foundCo = CODEOWNERS_PATHS.find((p) => specialFiles.has(p)); const coVerdict = strict ? 'BLOCKED' : 'ADVISORY';
  if (!foundCo) findings.push(makeFinding('security:repo-missing-codeowners', coVerdict, 'CODEOWNERS', 1, 'Missing CODEOWNERS file (CODEOWNERS, .github/CODEOWNERS, or docs/CODEOWNERS)'));
  else if (countValidCodeownersRules(specialFiles.get(foundCo)) === 0) findings.push(makeFinding('security:repo-missing-codeowners', coVerdict, foundCo, 1, `CODEOWNERS file "${foundCo}" defines zero valid owner rules`));
  if (!SECURITY_POLICY_PATHS.some((p) => specialFiles.has(p) && specialFiles.get(p).trim().length > 0)) findings.push(makeFinding('security:repo-missing-security-policy', 'ADVISORY', 'SECURITY.md', 1, 'Missing vulnerability disclosure policy (SECURITY.md or .github/SECURITY.md)'));
  const verdict = findings.some((f) => f.verdict === 'BLOCKED') ? 'BLOCKED' : (findings.some((f) => f.verdict === 'ADVISORY') ? 'ADVISORY' : 'PASSED');
  return finalizeReport({ rootDir: canonicalRoot, verdict, reason: null, strict, requireSignedCommits, fileDigests, branchProtectionDigest: bp.status === 'loaded' ? bp.digest : null, notChecked, findings, opts });
}
module.exports = { REPO_GOV_PREDICATE_TYPE, auditRepoGovernance, toSarif, renderMarkdown, signRepoGovernanceReport, verifyRepoGovernanceEnvelope, readRegularNoFollow, writeAtomicNoFollow };
