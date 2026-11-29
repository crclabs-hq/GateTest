'use strict';

/**
 * Offline Linux Boot, GRUB, Kernel-Lockdown, SELinux & TPM Secure-Boot Policy Auditor.
 * Zero-egress deterministic posture engine with four-state honesty and Ed25519 DSSE v1 signing.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const BOOT_AUDIT_PREDICATE_TYPE = 'https://gatetest.io/attestations/boot-kernel-integrity-audit/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const VALID_STATUSES = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const GRUB_DANGEROUS_PARAMS = new Set([
  'mitigations=off', 'nokaslr', 'selinux=0', 'apparmor=0', 'enforcing=0', 'lockdown=none', 'nosmep', 'nosmap',
]);
const RISKY_MODULES = new Set(['cramfs', 'freevxfs', 'hfs', 'hfsplus', 'udf', 'dccp', 'sctp', 'rds', 'tipc']);
const DISABLE_CMD_RE = /^\/(?:usr\/)?bin\/(?:true|false)(?:\s|$)/;
const GRUB_FILE_RE = /^(?:grub(?:\.cfg)?|default-grub.*)$/i;
const SELINUX_FILE_RE = /^selinux.*config.*$/i;
const MODPROBE_FILE_RE = /^(?:modprobe.*|.*blacklist.*)\.conf$/i;
const TPM_FILE_RE = /^.*(?:tpm|secureboot).*\.json$/i;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const codedError = (msg, code) => Object.assign(new Error(msg), { code });
const isSymlinkErr = (err) => Boolean(err && (err.code === 'ELOOP' || err.code === 'EMLINK'));

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function safeStrEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function readFileNoFollow(filePath, label = 'file', maxBytes = MAX_FILE_BYTES) {
  const resolved = path.resolve(String(filePath));
  let fd;
  try { fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    if (isSymlinkErr(err)) throw codedError(`Symlink refused by O_NOFOLLOW for ${label}: ${resolved}`, 'ELOOP');
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw codedError(`${label} must be a regular file: ${resolved}`, 'EINVAL');
    if (stat.size > maxBytes) throw codedError(`${label} exceeds size limit (${stat.size} > ${maxBytes} bytes)`, 'EFBIG');
    return { path: resolved, content: fs.readFileSync(fd, 'utf8') };
  } finally { fs.closeSync(fd); }
}

function writeFileAtomicNoFollow(destPath, content, label = 'output') {
  const resolved = path.resolve(String(destPath));
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o755 });
  let fd;
  try { fd = fs.openSync(resolved, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW, 0o644); } catch (err) {
    if (isSymlinkErr(err)) throw codedError(`Symlink refused by O_NOFOLLOW for ${label}: ${resolved}`, 'ELOOP');
    throw err;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw codedError(`${label} destination must be a regular file: ${resolved}`, 'EINVAL');
    fs.writeFileSync(fd, Buffer.from(content, 'utf8'));
    fs.fsyncSync(fd);
    return resolved;
  } finally { fs.closeSync(fd); }
}

function classifyPolicyFile(filePath) {
  const base = path.basename(filePath);
  const parent = path.basename(path.dirname(filePath)).toLowerCase();
  if (GRUB_FILE_RE.test(base)) return 'grub';
  if (SELINUX_FILE_RE.test(base) || (base.toLowerCase() === 'config' && parent === 'selinux')) return 'selinux';
  if (MODPROBE_FILE_RE.test(base) || (parent === 'modprobe.d' && /\.conf$/i.test(base))) return 'modprobe';
  if (TPM_FILE_RE.test(base)) return 'tpm';
  return null;
}

function collectPolicyFiles(targetPath) {
  const resolved = path.resolve(String(targetPath));
  const lstat = fs.lstatSync(resolved);
  if (lstat.isSymbolicLink()) throw codedError(`Symlink refused by O_NOFOLLOW for target: ${resolved}`, 'ELOOP');
  if (lstat.isFile()) {
    const kind = classifyPolicyFile(resolved);
    return kind ? [{ absPath: resolved, relPath: path.basename(resolved), kind }] : [];
  }
  if (!lstat.isDirectory()) throw codedError(`Target must be a regular file or directory: ${resolved}`, 'EINVAL');
  const results = [];
  const walk = (dir, ancestors) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!isExcludedDirAt(ancestors, entry.name)) walk(full, [...ancestors, entry.name]);
      } else if (entry.isFile()) {
        const kind = classifyPolicyFile(full);
        if (kind) results.push({ absPath: full, relPath: path.relative(resolved, full).split(path.sep).join('/'), kind });
      }
    }
  };
  walk(resolved, []);
  return results;
}

function auditGrub(content, file, findings) {
  content.split(/\r?\n/).forEach((rawLine, idx) => {
    const raw = rawLine.trim();
    if (!raw || raw.startsWith('#')) return;
    let tokens = null;
    const cmdline = /^GRUB_CMDLINE_LINUX(?:_[A-Z0-9_]+)?\s*=\s*(.+)$/i.exec(raw);
    if (cmdline) tokens = cmdline[1].replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '').split(/\s+/).filter(Boolean);
    else {
      const boot = /^linux(?:16|efi)?\s+(.+)$/i.exec(raw);
      if (boot) tokens = boot[1].replace(/\s+#.*$/, '').trim().split(/\s+/).slice(1);
    }
    if (!tokens) return;
    for (const tok of tokens) {
      const lower = tok.toLowerCase();
      if (GRUB_DANGEROUS_PARAMS.has(lower)) {
        findings.push({ rule: 'security:grub-security-disabled', severity: 'BLOCKING', file, line: idx + 1, message: `GRUB boot parameter "${tok}" disables host kernel hardening.` });
      } else if (lower === 'module.sig_enforce=0') {
        findings.push({ rule: 'security:kernel-module-signing-disabled', severity: 'BLOCKING', file, line: idx + 1, message: 'GRUB boot parameter "module.sig_enforce=0" disables signed kernel module enforcement.' });
      }
    }
  });
}

function auditSelinux(content, file, findings) {
  content.split(/\r?\n/).forEach((rawLine, idx) => {
    const raw = rawLine.trim();
    if (!raw || raw.startsWith('#')) return;
    const m = /^SELINUX\s*=\s*["']?([A-Za-z0-9_-]+)["']?/i.exec(raw);
    if (!m) return;
    const mode = m[1].toLowerCase();
    if (mode === 'disabled' || mode === 'permissive') {
      findings.push({ rule: 'security:selinux-permissive-or-disabled', severity: 'BLOCKING', file, line: idx + 1, message: `SELinux mode is "${mode}"; enforce "SELINUX=enforcing" for host mandatory access control.` });
    }
  });
}

function auditModprobe(content, file, findings) {
  const disabled = new Set();
  const parsed = [];
  content.split(/\r?\n/).forEach((rawLine, idx) => {
    const cleaned = rawLine.replace(/#.*$/, '').trim();
    if (!cleaned) return;
    const parts = cleaned.split(/\s+/);
    const verb = parts[0].toLowerCase();
    if (verb === 'blacklist' && parts[1]) disabled.add(parts[1].toLowerCase());
    else if (verb === 'install' && parts[1] && DISABLE_CMD_RE.test(parts.slice(2).join(' '))) disabled.add(parts[1].toLowerCase());
    parsed.push({ line: idx + 1, verb, parts });
  });
  for (const { line, verb, parts } of parsed) {
    let mod = null;
    if ((verb === 'options' || verb === 'softdep' || verb === 'modprobe' || verb === 'load') && parts[1]) mod = parts[1].toLowerCase();
    else if (verb === 'alias' && parts[2]) mod = parts[2].toLowerCase();
    else if (verb === 'install' && parts[1] && !DISABLE_CMD_RE.test(parts.slice(2).join(' '))) mod = parts[1].toLowerCase();
    else if (parts.length === 1 && RISKY_MODULES.has(verb)) mod = verb;
    if (mod && RISKY_MODULES.has(mod) && !disabled.has(mod)) {
      findings.push({ rule: 'security:kernel-module-signing-disabled', severity: 'ADVISORY', file, line, message: `Modprobe enables legacy kernel module "${mod}" without "install ${mod} /bin/true" or "blacklist ${mod}".` });
    }
  }
}

function auditTpmPolicy(content, file, findings) {
  const push = (message) => findings.push({ rule: 'security:tpm-secureboot-policy-weak', severity: 'BLOCKING', file, line: 1, message });
  let doc;
  try { doc = JSON.parse(content); } catch (err) { push(`TPM/SecureBoot policy JSON is invalid: ${err.message}`); return; }
  if (!isPlainObject(doc)) { push('TPM/SecureBoot policy JSON root must be an object.'); return; }
  if (doc.secureBootRequired === false) push('Policy sets secureBootRequired: false; require verified UEFI Secure Boot.');
  if (doc.tpmRequired === false) push('Policy sets tpmRequired: false; require hardware TPM measured boot.');
  if (doc.allowDebugFirmware === true) push('Policy sets allowDebugFirmware: true; disallow debug firmware in production.');
  if (Array.isArray(doc.pcrBanks)) {
    const banks = doc.pcrBanks.map((b) => String(b).toLowerCase().trim());
    if (banks.includes('sha1') && !banks.includes('sha256')) push('Policy pcrBanks relies on sha1 without sha256; require sha256 PCR measurements.');
  }
}

function auditBootKernelIntegrity(targetPath, opts = {}) {
  const resolved = path.resolve(String(targetPath));
  const files = collectPolicyFiles(resolved);
  const summary = { filesAudited: files.length, grubFiles: 0, selinuxFiles: 0, modprobeFiles: 0, tpmPolicies: 0, blocking: 0, advisory: 0 };
  const findings = [];
  for (const item of files) {
    const { content } = readFileNoFollow(item.absPath, item.relPath, MAX_FILE_BYTES);
    if (item.kind === 'grub') { summary.grubFiles += 1; auditGrub(content, item.relPath, findings); }
    else if (item.kind === 'selinux') { summary.selinuxFiles += 1; auditSelinux(content, item.relPath, findings); }
    else if (item.kind === 'modprobe') { summary.modprobeFiles += 1; auditModprobe(content, item.relPath, findings); }
    else if (item.kind === 'tpm') { summary.tpmPolicies += 1; auditTpmPolicy(content, item.relPath, findings); }
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule) || a.message.localeCompare(b.message));
  summary.blocking = findings.filter((f) => f.severity === 'BLOCKING').length;
  summary.advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const status = summary.filesAudited === 0 ? 'NOT CHECKED' : (summary.blocking > 0 ? 'BLOCKED' : (summary.advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const digestSha256 = sha256(canonicalJson({ status, summary, findings }));
  const report = { status, target: resolved, digestSha256, summary, findings, dsse: null };
  if (opts.signKeyPem) report.dsse = signDsse(report, opts.signKeyPem, opts);
  return report;
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# GateTest Boot & Kernel Integrity Audit Report', '',
    `- **Status:** ${report.status} | **Files Audited:** ${s.filesAudited} (GRUB: ${s.grubFiles}, SELinux: ${s.selinuxFiles}, modprobe: ${s.modprobeFiles}, TPM: ${s.tpmPolicies})`,
    `- **Findings:** ${s.blocking} blocking, ${s.advisory} advisory | **Digest:** \`${report.digestSha256}\``, '',
  ];
  if (report.status === 'NOT CHECKED') lines.push('No GRUB, SELinux, modprobe, or TPM/SecureBoot policy files were found in the target.');
  else if (report.findings.length === 0) lines.push('All offline boot, kernel-lockdown, SELinux, and TPM Secure-Boot checks passed.');
  else {
    lines.push('| Severity | Rule | File | Line | Message |', '|---|---|---|---|---|');
    for (const f of report.findings) lines.push(`| ${f.severity} | \`${f.rule}\` | \`${f.file}\` | ${f.line} | ${f.message} |`);
  }
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  const ruleIds = [...new Set(report.findings.map((f) => f.rule))].sort();
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'gatetest-boot-audit', rules: ruleIds.map((id) => ({ id })) } },
      results: report.findings.map((f) => ({
        ruleId: f.rule, level: f.severity === 'BLOCKING' ? 'error' : 'warning', message: { text: f.message },
        locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }],
      })),
      properties: { status: report.status, summary: report.summary, digestSha256: report.digestSha256, ...(report.dsse ? { dsse: report.dsse } : {}) },
    }],
  };
}

function signDsse(report, privateKeyPem, opts = {}) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: String(opts.subjectName || path.basename(report.target || 'boot-audit')), digest: { sha256: report.digestSha256 } }],
    predicateType: BOOT_AUDIT_PREDICATE_TYPE,
    predicate: { timestamp: opts.issuedAt || new Date().toISOString(), status: report.status, summary: report.summary, findings: report.findings },
  };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] };
}

function verifyDsse(envelope, publicKeyPem) {
  const fail = (reason) => ({ verified: false, ok: false, status: 'NOT CHECKED', keyId: null, statement: null, reason });
  if (!isPlainObject(envelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Ed25519 public key PEM is required');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or not canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope missing signatures');
  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Public key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const matching = envelope.signatures.filter((s) => isPlainObject(s) && safeStrEqual(s.keyid, expectedKeyId));
  if (matching.length === 0) return fail(`No DSSE signature matches trusted keyid "${expectedKeyId}"`);
  const pae = dssePae(envelope.payloadType, payloadBuf);
  let validSig = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pubKey, sigBuf)) { validSig = true; break; } } catch (err) { return fail(`Signature error: ${err.message}`); }
  }
  if (!validSig) return fail('DSSE Ed25519 cryptographic signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!isPlainObject(statement) || statement._type !== IN_TOTO_STATEMENT_TYPE) return fail('Invalid in-toto Statement v1 _type');
  if (statement.predicateType !== BOOT_AUDIT_PREDICATE_TYPE) return fail(`Unexpected predicateType "${statement.predicateType}"`);
  if (!isPlainObject(statement.predicate) || !VALID_STATUSES.has(statement.predicate.status)) return fail('Invalid audit predicate or status');
  return { verified: true, ok: true, status: statement.predicate.status, keyId: expectedKeyId, statement, reason: `Verified Ed25519 DSSE boot integrity audit (${statement.predicate.status})` };
}

module.exports = {
  BOOT_AUDIT_PREDICATE_TYPE, MAX_KEY_BYTES,
  auditBootKernelIntegrity, formatMarkdown, formatSarif, signDsse, verifyDsse, readFileNoFollow, writeFileAtomicNoFollow,
};
