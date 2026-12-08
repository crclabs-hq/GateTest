'use strict';

/**
 * Offline Linux Boot, GRUB, Kernel-Lockdown, SELinux & TPM Secure-Boot Policy Auditor.
 * Zero-egress deterministic posture engine with four-state honesty and Ed25519 DSSE v1 signing.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { canonicalJson, sha256Hex, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');
const { writeFileAtomicNoFollow: canonicalWriteFileAtomicNoFollow } = require('./atomic-write');
const { readRegularFileNoFollow } = require('./safe-fs');

const BOOT_AUDIT_PREDICATE_TYPE = 'https://gatetest.io/attestations/boot-kernel-integrity-audit/v1';
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const VALID_STATUSES = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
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
const codedError = (msg, code) => Object.assign(new Error(msg), { code });
const normDarwin = (p) => (typeof p === 'string' && p.trim() && !p.includes('\0') ? ((r) => (process.platform === 'darwin' && /^\/(?:tmp|var|etc)(?:\/|$)/.test(r) ? `/private${r}` : r))(path.resolve(p)) : p);
const pickRoot = (a) => (a === null || a === undefined ? null : (typeof a === 'object' && !Array.isArray(a) ? ((k) => (k ? (a[k] === null ? '' : normDarwin(a[k])) : null))(['rootDir', 'rootReal', 'realRoot'].find((k) => Object.prototype.hasOwnProperty.call(a, k) && a[k] !== undefined)) : normDarwin(a)));

function readFileNoFollow(filePath, label = 'file', maxBytes = MAX_FILE_BYTES, rootDir = null) {
  const resolved = path.resolve(String(filePath));
  const r = readRegularFileNoFollow(normDarwin(typeof filePath === 'string' ? filePath : String(filePath)), maxBytes, pickRoot(rootDir));
  if (r.ok) return { path: resolved, content: r.content };
  const errs = { 'symlink-refused': [`Symlink refused by O_NOFOLLOW for ${label}: ${resolved}`, 'ELOOP'], 'not-regular-file': [`${label} must be a regular file: ${resolved}`, 'EINVAL'], 'file-too-large': [`${label} exceeds size limit (${r.size} > ${maxBytes} bytes)`, 'EFBIG'], 'path-escape-refused': [`${label} escapes allowed root directory: ${resolved}`, 'EACCES'] };
  const [msg, code] = Object.prototype.hasOwnProperty.call(errs, r.reason) ? errs[r.reason] : [`Failed to read ${label}: ${r.reason || r.code || 'EIO'}`, r.code || 'EIO'];
  throw codedError(msg, code);
}

const writeFileAtomicNoFollow = (destPath, content, label = 'output') => canonicalWriteFileAtomicNoFollow(
  destPath,
  content,
  typeof label === 'object' && label !== null ? { mode: 0o644, ensureDir: true, dirMode: 0o755, ...label } : { label, mode: 0o644, ensureDir: true, dirMode: 0o755 },
);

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
        if (kind) results.push({ absPath: full, relPath: path.relative(resolved, full).split(path.sep).join('/'), kind, rootDir: resolved });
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
    const { content } = readFileNoFollow(item.absPath, item.relPath, MAX_FILE_BYTES, item.rootDir);
    if (item.kind === 'grub') { summary.grubFiles += 1; auditGrub(content, item.relPath, findings); }
    else if (item.kind === 'selinux') { summary.selinuxFiles += 1; auditSelinux(content, item.relPath, findings); }
    else if (item.kind === 'modprobe') { summary.modprobeFiles += 1; auditModprobe(content, item.relPath, findings); }
    else if (item.kind === 'tpm') { summary.tpmPolicies += 1; auditTpmPolicy(content, item.relPath, findings); }
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule) || a.message.localeCompare(b.message));
  summary.blocking = findings.filter((f) => f.severity === 'BLOCKING').length;
  summary.advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const status = summary.filesAudited === 0 ? 'NOT CHECKED' : (summary.blocking > 0 ? 'BLOCKED' : (summary.advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const digestSha256 = sha256Hex(canonicalJson({ status, summary, findings }));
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

const signDsse = (report, privateKeyPem, opts = {}) => signDsseStatement(report, privateKeyPem, {
  predicateType: BOOT_AUDIT_PREDICATE_TYPE,
  buildSubjects: (r) => [{ name: String(opts.subjectName || path.basename(r.target || 'boot-audit')), digest: { sha256: r.digestSha256 } }],
  buildPredicate: (r) => ({ timestamp: opts.issuedAt || new Date().toISOString(), status: r.status, summary: r.summary, findings: r.findings }),
});

const verifyDsse = (envelope, publicKeyPem) => {
  const res = verifyDsseStatement(envelope, publicKeyPem, { predicateType: BOOT_AUDIT_PREDICATE_TYPE });
  if (!res.ok) return { ...res, keyId: null, statement: null };
  if (!VALID_STATUSES.has(res.predicate.status)) return { verified: false, ok: false, valid: false, status: 'tampered', keyId: null, statement: null, reason: 'Invalid audit predicate or status' };
  return { ...res, status: res.predicate.status, reason: `Verified Ed25519 DSSE boot integrity audit (${res.predicate.status})` };
};

module.exports = {
  BOOT_AUDIT_PREDICATE_TYPE, MAX_KEY_BYTES,
  auditBootKernelIntegrity, formatMarkdown, formatSarif, signDsse, verifyDsse, readFileNoFollow, writeFileAtomicNoFollow,
};
