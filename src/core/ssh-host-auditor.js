'use strict';

/** Offline SSH Daemon (sshd_config), Cloud-Init & Linux Sysctl Host Hardening Auditor. */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt, isAuditNonProdDir } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const PREDICATE_TYPE = 'https://gatetest.io/attestation/ssh-host-hardening/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_FILE_BYTES = 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const WEAK_SSH_ALGOS = new Set([
  'arcfour', 'arcfour128', 'arcfour256', '3des-cbc', 'aes128-cbc', 'aes192-cbc', 'aes256-cbc', 'blowfish-cbc',
  'cast128-cbc', 'hmac-sha1', 'hmac-sha1-96', 'hmac-md5', 'hmac-md5-96', 'hmac-ripemd160',
  'diffie-hellman-group1-sha1', 'diffie-hellman-group14-sha1', 'diffie-hellman-group-exchange-sha1',
]);

const RULE_META = Object.freeze({
  'security:ssh-permit-root-login': { severity: 'BLOCKING', category: 'ssh', title: 'SSH root login permitted', remediation: 'Set PermitRootLogin no or prohibit-password.' },
  'security:ssh-password-auth': { severity: 'BLOCKING', category: 'ssh', title: 'SSH password authentication enabled', remediation: 'Set PasswordAuthentication no and require keys/certificates.' },
  'security:ssh-empty-passwords': { severity: 'BLOCKING', category: 'ssh', title: 'SSH empty passwords permitted', remediation: 'Set PermitEmptyPasswords no.' },
  'tls-security:ssh-weak-crypto': { severity: 'BLOCKING', category: 'ssh', title: 'SSH weak cipher, MAC, or KEX enabled', remediation: 'Use modern AEAD/ETM ciphers, MACs, and curve25519 KEX.' },
  'security:ssh-forwarding-enabled': { severity: 'ADVISORY', category: 'ssh', title: 'SSH TCP or X11 forwarding enabled', remediation: 'Set AllowTcpForwarding no and X11Forwarding no.' },
  'security:ssh-max-auth-tries': { severity: 'ADVISORY', category: 'ssh', title: 'SSH MaxAuthTries exceeds hardened threshold', remediation: 'Set MaxAuthTries to 4 or fewer.' },
  'security:cloudinit-pwauth-or-plaintext-secret': { severity: 'BLOCKING', category: 'cloud-init', title: 'Cloud-init enables SSH password auth or plaintext credentials', remediation: 'Set ssh_pwauth: false, lock_passwd: true, and provision SSH keys.' },
  'security:cloudinit-unverified-pipe-exec': { severity: 'BLOCKING', category: 'cloud-init', title: 'Cloud-init runcmd pipes remote download into a shell', remediation: 'Download, verify SHA-256 checksum/signature, then execute explicitly.' },
  'security:sysctl-kernel-hardening': { severity: 'BLOCKING', category: 'sysctl', title: 'Linux sysctl kernel or network hardening disabled', remediation: 'Enforce ASLR=2, ptrace_scope>=1, disable redirects/source routing, enable tcp_syncookies=1.' },
});

const SYSCTL_BAD = Object.freeze({
  'kernel.randomize_va_space': ['0', 'BLOCKING', 'ASLR disabled (kernel.randomize_va_space = 0); expected 2'],
  'kernel.yama.ptrace_scope': ['0', 'ADVISORY', 'Unrestricted ptrace (kernel.yama.ptrace_scope = 0); expected >= 1'],
  'net.ipv4.conf.all.accept_redirects': ['1', 'ADVISORY', 'ICMP redirects accepted (net.ipv4.conf.all.accept_redirects = 1); expected 0'],
  'net.ipv4.conf.default.accept_redirects': ['1', 'ADVISORY', 'ICMP redirects accepted (net.ipv4.conf.default.accept_redirects = 1); expected 0'],
  'net.ipv4.conf.all.accept_source_route': ['1', 'BLOCKING', 'IPv4 source routing accepted (net.ipv4.conf.all.accept_source_route = 1); expected 0'],
  'net.ipv4.conf.default.accept_source_route': ['1', 'BLOCKING', 'IPv4 source routing accepted (net.ipv4.conf.default.accept_source_route = 1); expected 0'],
  'net.ipv4.tcp_syncookies': ['0', 'BLOCKING', 'TCP SYN cookies disabled (net.ipv4.tcp_syncookies = 0); expected 1'],
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const stripHashComment = (line) => { const idx = line.indexOf('#'); return (idx === -1 ? line : line.slice(0, idx)).trim(); };
const makeFinding = (rule, file, line, message, severity) => ({
  rule, severity: severity || RULE_META[rule].severity, category: RULE_META[rule].category,
  file, line, message, remediation: RULE_META[rule].remediation,
});

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function readRegularUtf8(absPath) {
  let fd = null;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_FILE', reason: 'Not a regular file' };
    if (st.size > MAX_FILE_BYTES) return { ok: false, code: 'TOO_LARGE', reason: `Exceeds ${MAX_FILE_BYTES} byte limit` };
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), sha256: sha256Hex(buf), bytes: buf.length };
  } catch (err) {
    const code = (err && err.code) || 'READ_ERROR';
    return { ok: false, code, reason: code === 'ELOOP' ? 'Symlink refused (O_NOFOLLOW)' : (err && err.message) || 'Read failed' };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; /* error-ok: fd close cleanup */ } }
  }
}

function auditSshdContent(content, relPath) {
  const findings = [];
  content.split(/\r?\n/).forEach((line, i) => {
    const m = /^([A-Za-z0-9]+)(?:\s*=\s*|\s+)(.+)$/.exec(stripHashComment(line));
    if (!m) return;
    const key = m[1].toLowerCase(), rawVal = m[2].trim(), val = rawVal.toLowerCase(), ln = i + 1;
    if (key === 'permitrootlogin' && val === 'yes') findings.push(makeFinding('security:ssh-permit-root-login', relPath, ln, 'PermitRootLogin is set to yes'));
    else if (key === 'passwordauthentication' && val === 'yes') findings.push(makeFinding('security:ssh-password-auth', relPath, ln, 'PasswordAuthentication is set to yes'));
    else if (key === 'permitemptypasswords' && val === 'yes') findings.push(makeFinding('security:ssh-empty-passwords', relPath, ln, 'PermitEmptyPasswords is set to yes'));
    else if ((key === 'ciphers' || key === 'macs' || key === 'kexalgorithms') && !val.startsWith('-')) {
      const weak = val.replace(/^[+^]/, '').split(',').map((s) => s.trim()).filter((s) => s && !s.startsWith('-') && WEAK_SSH_ALGOS.has(s));
      if (weak.length) findings.push(makeFinding('tls-security:ssh-weak-crypto', relPath, ln, `${m[1]} enables weak algorithm(s): ${weak.join(', ')}`));
    } else if ((key === 'allowtcpforwarding' && /^(?:yes|all|local|remote)$/.test(val)) || (key === 'x11forwarding' && val === 'yes')) {
      findings.push(makeFinding('security:ssh-forwarding-enabled', relPath, ln, `${m[1]} is set to ${rawVal}`));
    } else if (key === 'maxauthtries' && Number.parseInt(val, 10) > 4) {
      findings.push(makeFinding('security:ssh-max-auth-tries', relPath, ln, `MaxAuthTries is ${Number.parseInt(val, 10)} (recommended <= 4)`));
    }
  });
  return findings;
}

function isNonEmptyPlaintext(raw) {
  const v = raw.trim().replace(/^['"]|['"]$/g, '').trim();
  return Boolean(v) && !['false', 'null', '~', '!', '*', 'none'].includes(v.toLowerCase()) && !/^\$(?:6|5|y|2[abxy])\$/.test(v);
}

function auditCloudInitContent(content, relPath) {
  const findings = [];
  let section = null, sectionIndent = -1, chpasswdFlagged = false;
  content.split(/\r?\n/).forEach((rawLine, i) => {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (section && indent <= sectionIndent && !trimmed.startsWith('-')) { section = null; sectionIndent = -1; }
    const clean = stripHashComment(rawLine), ln = i + 1;
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(clean);
    if (kv) {
      const k = kv[1].toLowerCase(), v = kv[2].trim();
      if (k === 'ssh_pwauth' && /^(?:true|yes|on|1)$/i.test(v)) findings.push(makeFinding('security:cloudinit-pwauth-or-plaintext-secret', relPath, ln, 'Cloud-init enables ssh_pwauth'));
      else if ((k === 'password' || k === 'plain_text_passwd') && isNonEmptyPlaintext(v)) findings.push(makeFinding('security:cloudinit-pwauth-or-plaintext-secret', relPath, ln, `Cloud-init sets plaintext ${kv[1]}`));
      else if (k === 'chpasswd') {
        section = 'chpasswd'; sectionIndent = indent; chpasswdFlagged = false;
        if (v && /list\s*:/.test(v)) { chpasswdFlagged = true; findings.push(makeFinding('security:cloudinit-pwauth-or-plaintext-secret', relPath, ln, 'Cloud-init chpasswd contains inline credentials')); }
      } else if (k === 'runcmd' || k === 'bootcmd') { section = 'runcmd'; sectionIndent = indent; }
      else if (section === 'chpasswd' && k === 'list' && !chpasswdFlagged) { chpasswdFlagged = true; findings.push(makeFinding('security:cloudinit-pwauth-or-plaintext-secret', relPath, ln, 'Cloud-init chpasswd list embeds plaintext credentials')); }
    }
    if (section === 'runcmd' && /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/)?(?:sh|bash|dash|ash|zsh)\b/i.test(clean)) {
      findings.push(makeFinding('security:cloudinit-unverified-pipe-exec', relPath, ln, 'Cloud-init runcmd pipes curl/wget output directly into a shell'));
    }
  });
  return findings;
}

function auditSysctlContent(content, relPath) {
  const findings = [];
  content.split(/\r?\n/).forEach((line, i) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) return;
    const m = /^-?([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(stripHashComment(trimmed));
    const spec = m && SYSCTL_BAD[m[1].toLowerCase()];
    if (spec && m[2].trim() === spec[0]) findings.push(makeFinding('security:sysctl-kernel-hardening', relPath, i + 1, spec[2], spec[1]));
  });
  return findings;
}

function classifyByPath(relPath) {
  const norm = relPath.replace(/\\/g, '/'), base = path.posix.basename(norm), parent = path.posix.basename(path.posix.dirname(norm));
  if (base === 'sshd_config' || base.endsWith('.sshd_config') || ((parent === 'sshd_config.d' || parent === 'ssh') && base.endsWith('.conf'))) return 'ssh';
  if (base === 'sysctl.conf' || ((parent === 'sysctl.d' || parent === 'sysctl') && base.endsWith('.conf'))) return 'sysctl';
  if (/^cloud-init.*\.ya?ml$/i.test(base) || /^user-data(?:\.[A-Za-z0-9_-]+)?$/i.test(base)) return 'cloud-init';
  return null;
}

function discoverTargets(targetPath) {
  const abs = path.resolve(targetPath || '.');
  let st;
  try { st = fs.lstatSync(abs); } catch (err) { return { files: [], notChecked: [{ path: targetPath, code: (err && err.code) || 'ENOENT', reason: 'Target path missing or unreadable' }] }; }
  if (st.isSymbolicLink()) return { files: [], notChecked: [{ path: targetPath, code: 'ELOOP', reason: 'Symlink target refused' }] };
  const files = [], notChecked = [];
  const inspectFile = (full, rel) => {
    let kind = classifyByPath(rel);
    const read = readRegularUtf8(full);
    if (!read.ok) { if (kind) notChecked.push({ path: rel, code: read.code, reason: read.reason }); return; }
    if (!kind && /^#cloud-config\b/.test(read.content.split(/\r?\n/, 1)[0] || '')) kind = 'cloud-init';
    if (kind) files.push({ kind, relPath: rel, read });
  };
  if (st.isFile()) { inspectFile(abs, path.basename(abs)); return { files, notChecked }; }
  if (!st.isDirectory()) return { files: [], notChecked: [{ path: targetPath, code: 'EINVAL', reason: 'Unsupported target type' }] };
  const walk = (dir, ancestors) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch (err) { notChecked.push({ path: ancestors.join('/') || '.', code: (err && err.code) || 'EACCES', reason: 'Directory unreadable' }); return; }
    for (const e of entries) {
      const full = path.join(dir, e.name), rel = [...ancestors, e.name].join('/');
      if (e.isSymbolicLink()) { if (classifyByPath(rel)) notChecked.push({ path: rel, code: 'ELOOP', reason: 'Symlink refused' }); continue; }
      if (e.isDirectory()) { if (!isExcludedDirAt(ancestors, e.name) && !isAuditNonProdDir(ancestors, e.name)) walk(full, [...ancestors, e.name]); continue; }
      if (e.isFile() && (classifyByPath(rel) || /\.(?:ya?ml|cfg|conf|txt)$/i.test(e.name) || !e.name.includes('.'))) inspectFile(full, rel);
    }
  };
  walk(abs, []);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { files, notChecked };
}

function auditHostConfigs(targetPath, opts = {}) {
  const disc = discoverTargets(targetPath), findings = [], audited = [];
  for (const item of disc.files) {
    audited.push({ path: item.relPath, kind: item.kind, sha256: item.read.sha256, bytes: item.read.bytes });
    if (item.kind === 'ssh') findings.push(...auditSshdContent(item.read.content, item.relPath));
    else if (item.kind === 'cloud-init') findings.push(...auditCloudInitContent(item.read.content, item.relPath));
    else if (item.kind === 'sysctl') findings.push(...auditSysctlContent(item.read.content, item.relPath));
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  const blockingCount = findings.filter((f) => f.severity === 'BLOCKING').length;
  const advisoryCount = findings.filter((f) => f.severity === 'ADVISORY').length;
  let status = 'PASSED', reason = `Audited ${audited.length} host config file(s) with 0 findings`;
  if (!audited.length || (disc.notChecked.length && !blockingCount)) {
    status = 'NOT CHECKED';
    reason = disc.notChecked.length ? `Incomplete audit: ${disc.notChecked.length} target(s) unreadable` : 'No sshd_config, cloud-init, or sysctl files discovered';
  } else if (blockingCount) { status = 'BLOCKED'; reason = `Detected ${blockingCount} blocking host hardening finding(s)`; }
  else if (advisoryCount) { status = 'ADVISORY'; reason = `Detected ${advisoryCount} advisory host hardening finding(s)`; }
  const report = {
    schemaVersion: '1.0.0', predicateType: PREDICATE_TYPE, generatedAt: opts.generatedAt || new Date().toISOString(),
    target: path.basename(path.resolve(targetPath || '.')), status, verdict: status, reason, files: audited, findings, notChecked: disc.notChecked,
    summary: { filesAudited: audited.length, filesSkipped: disc.notChecked.length, blockingCount, advisoryCount, findingCount: findings.length },
  };
  if (opts.signKeyPem) report.dsse = signHostAuditReport(report, opts.signKeyPem, opts.keyId);
  return report;
}

function formatMarkdown(report) {
  const lines = [
    '# GateTest Sovereign Host Hardening Audit', '', `- **Status:** \`${report.status}\``, `- **Reason:** ${report.reason}`,
    `- **Files Audited:** ${report.summary.filesAudited} (Skipped: ${report.summary.filesSkipped})`,
    `- **Findings:** ${report.summary.blockingCount} blocking, ${report.summary.advisoryCount} advisory`, '',
  ];
  if (report.findings.length) {
    lines.push('## Findings', '', '| Severity | Rule | Location | Message |', '| --- | --- | --- | --- |',
      ...report.findings.map((f) => `| ${f.severity} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message} |`), '');
  }
  return lines.join('\n');
}

const formatSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: {
      driver: {
        name: 'GateTest Sovereign Host Hardening Auditor', informationUri: 'https://gatetest.io',
        rules: Object.entries(RULE_META).map(([ruleKey, r]) => ({
          id: ruleKey, shortDescription: { text: r.title }, help: { text: r.remediation },
          defaultConfiguration: { level: r.severity === 'BLOCKING' ? 'error' : 'warning' },
        })),
      },
    },
    results: (report.findings || []).map((f) => ({
      ruleId: f.rule, level: f.severity === 'BLOCKING' ? 'error' : 'warning', message: { text: f.message },
      locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: Math.max(1, f.line) } } }],
    })),
  }],
});

function signHostAuditReport(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object' || !privateKeyPem) throw new TypeError('report and Ed25519 privateKeyPem are required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const cleanReport = { ...report };
  delete cleanReport.dsse;
  const subjects = (cleanReport.files || []).length
    ? cleanReport.files.map((f) => ({ name: f.path, digest: { sha256: f.sha256 } }))
    : [{ name: cleanReport.target || 'host-audit', digest: { sha256: sha256Hex(canonicalJson(cleanReport)) } }];
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: subjects, predicateType: PREDICATE_TYPE, predicate: cleanReport }), 'utf8');
  return {
    payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'),
    signatures: [{ keyid: keyId || keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }],
  };
}

function verifyHostAuditDsse(envelope, publicKeyPem) {
  const fail = (reason, status = 'invalid') => ({ ok: false, verified: false, status, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('Invalid DSSE envelope');
  if (!publicKeyPem) return fail('No public key provided', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType: ${envelope.payloadType}`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Malformed DSSE payload or missing signatures');
  let pubKey;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`); }
  catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.find((e) => {
    const sigBuf = e && decodeStrictBase64(e.sig);
    if (!sigBuf || sigBuf.length !== 64) return false;
    try { return crypto.verify(null, pae, pubKey, sigBuf); } catch (err) { void err; return false; /* error-ok: signature rejected */ }
  });
  if (!matched) return fail('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PREDICATE_TYPE) return fail('Statement type or predicateType mismatch');
  return { ok: true, verified: true, status: 'verified', keyId: matched.keyid || keyIdForPublicKey(pubKey), report: statement.predicate, statement };
}

module.exports = {
  PREDICATE_TYPE, RULE_META, auditSshdContent, auditCloudInitContent, auditSysctlContent,
  auditHostConfigs, formatMarkdown, formatSarif, signHostAuditReport, verifyHostAuditDsse,
};
