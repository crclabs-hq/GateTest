'use strict';
/**
 * Offline Container Runtime Hardening Auditor (Docker daemon.json, containerd TOML, seccomp JSON).
 * Bounded O_NOFOLLOW reads, four-state honesty, Markdown, SARIF 2.1.0, and Ed25519 DSSE signing.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const PKG_VERSION = require('../../package.json').version;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_FILE_BYTES = 1024 * 1024;
const PREDICATE_TYPE = 'https://gatetest.io/attestation/container-runtime-audit/v1';
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const RULES = Object.freeze({
  DOCKER_DEFAULTS: 'security:docker-daemon-unsafe-defaults',
  DOCKER_NET: 'tls-security:docker-daemon-insecure-registry-or-tcp',
  CONTAINERD: 'security:containerd-unsafe-runtime',
  SECCOMP: 'security:seccomp-profile-overpermissive',
});

const DANGEROUS_SYSCALLS = Object.freeze(new Set([
  'ptrace', 'mount', 'bpf', 'kexec_load', 'init_module', 'finit_module', 'unshare', 'setns',
]));

const CONTAINERD_UNSAFE_RE = /^\s*(?:[\w".-]+\.)?(insecure_skip_verify|disable_apparmor|enable_unprivileged_icmp|privileged_without_host_devices)\s*=\s*true(?:\s*(?:#.*)?$)/;

function readBoundedNoFollow(filePath, maxBytes = MAX_FILE_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(path.resolve(filePath), fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'EINVAL', reason: 'not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'EFBIG', reason: `exceeds ${maxBytes} byte ceiling` };
    const buf = Buffer.allocUnsafe(Math.min(st.size + 1, maxBytes + 1));
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > maxBytes) return { ok: false, code: 'EFBIG', reason: `exceeds ${maxBytes} byte ceiling` };
    return { ok: true, content: buf.subarray(0, offset).toString('utf8') };
  } catch (err) {
    const reason = err && err.code === 'ELOOP' ? 'symlink refused (O_NOFOLLOW)' : (err && err.message ? err.message : String(err));
    return { ok: false, code: (err && err.code) || 'EIO', reason };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { process.emitWarning(closeErr.message); } }
  }
}

function writeNoFollow(filePath, content) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let fd = null;
  try {
    fd = fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW, 0o644);
    if (!fs.fstatSync(fd).isFile()) throw Object.assign(new Error(`Refused non-regular output: ${filePath}`), { code: 'EINVAL' });
    fs.writeFileSync(fd, content, 'utf8');
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { process.emitWarning(closeErr.message); } }
  }
}

function candidateKindByName(baseName) {
  const lower = baseName.toLowerCase();
  if (lower === 'daemon.json' || (lower.includes('docker-daemon') && lower.endsWith('.json'))) return 'docker';
  if (lower.includes('containerd') && lower.endsWith('.toml')) return 'containerd';
  if (lower === 'config.toml') return 'config-toml';
  if (lower.includes('seccomp') && lower.endsWith('.json')) return 'seccomp';
  return null;
}

function findKeyLine(text, key) {
  const lines = text.split(/\r?\n/);
  const needle = `"${key}"`;
  for (let i = 0; i < lines.length; i += 1) if (lines[i].includes(needle)) return i + 1;
  return 1;
}

function parseJsonObject(relFile, text, kindLabel, notChecked) {
  let cfg;
  try { cfg = JSON.parse(text); } catch (err) { notChecked.push({ file: relFile, reason: `invalid JSON: ${err.message}` }); return null; }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    notChecked.push({ file: relFile, reason: `${kindLabel} root must be a JSON object` });
    return null;
  }
  return cfg;
}

function auditDockerDaemon(relFile, text, findings, notChecked) {
  const cfg = parseJsonObject(relFile, text, 'daemon.json', notChecked);
  if (!cfg) return false;
  const add = (rule, severity, key, message) => findings.push({ file: relFile, line: findKeyLine(text, key), rule, severity, message });
  if (cfg.icc === true) add(RULES.DOCKER_DEFAULTS, 'blocking', 'icc', 'Docker daemon enables inter-container communication (icc: true); set icc to false.');
  if (cfg['no-new-privileges'] !== true) add(RULES.DOCKER_DEFAULTS, 'blocking', 'no-new-privileges', 'Docker daemon lacks no-new-privileges: true; set no-new-privileges to true.');
  if (cfg['live-restore'] === false) add(RULES.DOCKER_DEFAULTS, 'blocking', 'live-restore', 'Docker daemon disables live-restore (live-restore: false); enable live-restore.');
  if (typeof cfg['userns-remap'] !== 'string' || !cfg['userns-remap'].trim()) add(RULES.DOCKER_DEFAULTS, 'blocking', 'userns-remap', 'Docker daemon omits userns-remap; enable user namespace remapping.');
  const ulimits = cfg['default-ulimits'];
  if (!ulimits || typeof ulimits !== 'object' || Array.isArray(ulimits) || Object.keys(ulimits).length === 0) add(RULES.DOCKER_DEFAULTS, 'advisory', 'default-ulimits', 'Docker daemon omits default-ulimits; configure resource limits.');
  if (Array.isArray(cfg['insecure-registries']) && cfg['insecure-registries'].length > 0) add(RULES.DOCKER_NET, 'blocking', 'insecure-registries', 'Docker daemon configures insecure-registries without TLS verification.');
  const hosts = Array.isArray(cfg.hosts) ? cfg.hosts : (typeof cfg.hosts === 'string' ? [cfg.hosts] : []);
  const unencryptedTcp = hosts.filter((h) => typeof h === 'string' && /^tcp:\/\//i.test(h.trim()));
  if (unencryptedTcp.length > 0 && cfg.tlsverify !== true) add(RULES.DOCKER_NET, 'blocking', 'hosts', `Docker daemon exposes TCP host (${unencryptedTcp[0]}) without tlsverify: true.`);
  return true;
}

function auditContainerdToml(relFile, text, findings) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = CONTAINERD_UNSAFE_RE.exec(lines[i]);
    if (m) findings.push({ file: relFile, line: i + 1, rule: RULES.CONTAINERD, severity: 'blocking', message: `containerd enables unsafe runtime setting ${m[1]} = true; set ${m[1]} = false.` });
  }
  return true;
}

function auditSeccompProfile(relFile, text, findings, notChecked) {
  const cfg = parseJsonObject(relFile, text, 'seccomp profile', notChecked);
  if (!cfg) return false;
  if (cfg.defaultAction === 'SCMP_ACT_ALLOW') findings.push({ file: relFile, line: findKeyLine(text, 'defaultAction'), rule: RULES.SECCOMP, severity: 'blocking', message: 'Seccomp profile uses defaultAction SCMP_ACT_ALLOW; enforce default-deny (SCMP_ACT_ERRNO).' });
  const allowedDangerous = new Set();
  for (const entry of Array.isArray(cfg.syscalls) ? cfg.syscalls : []) {
    if (!entry || entry.action !== 'SCMP_ACT_ALLOW') continue;
    const names = Array.isArray(entry.names) ? entry.names : (typeof entry.name === 'string' ? [entry.name] : []);
    for (const name of names) if (typeof name === 'string' && DANGEROUS_SYSCALLS.has(name)) allowedDangerous.add(name);
  }
  if (allowedDangerous.size > 0) {
    const sorted = [...allowedDangerous].sort();
    findings.push({ file: relFile, line: findKeyLine(text, sorted[0]), rule: RULES.SECCOMP, severity: 'blocking', message: `Seccomp profile allows host-escape syscall(s) with SCMP_ACT_ALLOW: ${sorted.join(', ')}.` });
  }
  return true;
}

function collectCandidates(targetAbs, notChecked) {
  const out = [];
  let st;
  try { st = fs.lstatSync(targetAbs); } catch (err) { notChecked.push({ file: targetAbs, reason: err && err.message ? err.message : String(err) }); return out; }
  if (st.isSymbolicLink()) { notChecked.push({ file: path.basename(targetAbs), reason: 'symlink refused (O_NOFOLLOW)' }); return out; }
  if (st.isFile()) {
    const kind = candidateKindByName(path.basename(targetAbs));
    if (kind) out.push({ abs: targetAbs, rel: path.basename(targetAbs), kind });
    return out;
  }
  if (!st.isDirectory()) return out;
  const walk = (dirAbs, ancestors) => {
    let entries;
    try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch (err) {
      notChecked.push({ file: ancestors.join('/') || '.', reason: err && err.message ? err.message : String(err) });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dirAbs, entry.name);
      const rel = [...ancestors, entry.name].join('/');
      if (entry.isSymbolicLink()) { if (candidateKindByName(entry.name)) notChecked.push({ file: rel, reason: 'symlink refused (O_NOFOLLOW)' }); continue; }
      if (entry.isDirectory()) { if (!isExcludedDirAt(ancestors, entry.name)) walk(full, [...ancestors, entry.name]); continue; }
      if (!entry.isFile()) continue;
      const kind = candidateKindByName(entry.name);
      if (kind) out.push({ abs: full, rel, kind });
    }
  };
  walk(targetAbs, []);
  return out;
}

function auditContainerRuntime(targetPath, opts = {}) {
  const targetAbs = path.resolve(targetPath || '.');
  const findings = [];
  const notChecked = [];
  const summary = { filesAudited: 0, dockerDaemons: 0, containerdConfigs: 0, seccompProfiles: 0, blocking: 0, advisory: 0 };

  for (const item of collectCandidates(targetAbs, notChecked)) {
    const read = readBoundedNoFollow(item.abs, opts.maxBytes || MAX_FILE_BYTES);
    if (!read.ok) { notChecked.push({ file: item.rel, reason: read.reason }); continue; }
    if (item.kind === 'config-toml' && !/\bcontainerd\b|io\.containerd/i.test(read.content)) continue;
    if (item.kind === 'docker' && auditDockerDaemon(item.rel, read.content, findings, notChecked)) summary.dockerDaemons += 1;
    else if ((item.kind === 'containerd' || item.kind === 'config-toml') && auditContainerdToml(item.rel, read.content, findings)) summary.containerdConfigs += 1;
    else if (item.kind === 'seccomp' && auditSeccompProfile(item.rel, read.content, findings, notChecked)) summary.seccompProfiles += 1;
  }

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule) || a.message.localeCompare(b.message));
  notChecked.sort((a, b) => a.file.localeCompare(b.file) || a.reason.localeCompare(b.reason));
  summary.filesAudited = summary.dockerDaemons + summary.containerdConfigs + summary.seccompProfiles;
  summary.blocking = findings.filter((f) => f.severity === 'blocking').length;
  summary.advisory = findings.filter((f) => f.severity === 'advisory').length;

  const status = summary.filesAudited === 0 ? 'NOT CHECKED'
    : (summary.blocking > 0 ? 'BLOCKED' : (summary.advisory > 0 ? 'ADVISORY' : (notChecked.length > 0 ? 'NOT CHECKED' : 'PASSED')));
  const report = { schema: 'gatetest.container-runtime-audit/v1', toolVersion: PKG_VERSION, target: targetAbs, status, summary, findings, notChecked };
  if (opts.signKeyPem) report.dsse = signDsse(report, opts.signKeyPem, opts);
  return report;
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# GateTest Container Runtime Hardening Audit', '',
    `- **Status:** ${report.status}`,
    `- **Files Audited:** ${s.filesAudited} (docker: ${s.dockerDaemons}, containerd: ${s.containerdConfigs}, seccomp: ${s.seccompProfiles})`,
    `- **Findings:** ${s.blocking} blocking, ${s.advisory} advisory`,
  ];
  if (report.findings.length > 0) {
    lines.push('', '| File | Line | Severity | Rule | Message |', '| --- | ---: | --- | --- | --- |');
    for (const f of report.findings) lines.push(`| \`${f.file}\` | ${f.line} | ${f.severity} | \`${f.rule}\` | ${f.message.replace(/\|/g, '\\|')} |`);
  }
  if (report.notChecked.length > 0) { lines.push('', '## Not Checked'); for (const n of report.notChecked) lines.push(`- \`${n.file}\`: ${n.reason}`); }
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  const rulesMap = new Map();
  const results = [];
  for (const f of report.findings || []) {
    const level = f.severity === 'blocking' ? 'error' : 'warning';
    if (!rulesMap.has(f.rule)) rulesMap.set(f.rule, { id: f.rule, shortDescription: { text: `Container runtime hardening rule ${f.rule}` }, defaultConfiguration: { level } });
    else if (level === 'error') rulesMap.get(f.rule).defaultConfiguration.level = 'error';
    results.push({ ruleId: f.rule, level, message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: Math.max(1, Number(f.line) || 1) } } }] });
  }
  return {
    $schema: SARIF_SCHEMA, version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'GateTest Container Runtime Auditor', version: PKG_VERSION, informationUri: 'https://gatetest.io', rules: [...rulesMap.values()].sort((a, b) => a.id.localeCompare(b.id)) } },
      results, properties: { status: report.status, summary: report.summary, notCheckedCount: (report.notChecked || []).length },
    }],
  };
}

function signDsse(report, privateKeyPem, opts = {}) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const core = { schema: report.schema, status: report.status, summary: report.summary, findings: report.findings, notChecked: report.notChecked };
  const digest = crypto.createHash('sha256').update(canonicalJson(core)).digest('hex');
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: path.basename(report.target || 'target'), digest: { sha256: digest } }],
    predicateType: PREDICATE_TYPE,
    predicate: { ...core, toolVersion: PKG_VERSION, timestamp: opts.issuedAt || new Date().toISOString() },
  };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyIdForPublicKey(crypto.createPublicKey(privKey)), sig }] };
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function verifyDsse(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || envelope.payloadType !== DSSE_PAYLOAD_TYPE) return { ok: false, verified: false, reason: 'Invalid DSSE envelope' };
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return { ok: false, verified: false, reason: 'Invalid DSSE payload or signatures' };
  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return { ok: false, verified: false, reason: 'Trusted key must be ed25519' };
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return { ok: false, verified: false, reason: `Invalid public key: ${err.message}` }; }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const expectedBuf = Buffer.from(expectedKeyId, 'utf8');
  const verified = envelope.signatures.some((entry) => {
    if (!entry || typeof entry.keyid !== 'string') return false;
    const keyBuf = Buffer.from(entry.keyid, 'utf8');
    if (keyBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(keyBuf, expectedBuf)) return false;
    const sigBuf = decodeStrictBase64(entry.sig);
    return Boolean(sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf));
  });
  if (!verified) return { ok: false, verified: false, reason: 'Ed25519 signature verification failed' };
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return { ok: false, verified: false, reason: `Invalid JSON payload: ${err.message}` }; }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PREDICATE_TYPE) {
    return { ok: false, verified: false, reason: 'Unexpected in-toto statement or predicate type' };
  }
  return { ok: true, verified: true, keyid: expectedKeyId, status: statement.predicate && statement.predicate.status, statement };
}

module.exports = {
  RULES, DANGEROUS_SYSCALLS, PREDICATE_TYPE, MAX_FILE_BYTES,
  readBoundedNoFollow, writeNoFollow, auditContainerRuntime, formatMarkdown, formatSarif, signDsse, verifyDsse,
};
