'use strict';

/**
 * Offline Message Broker & Cache Security Posture Auditor (Redis, RabbitMQ, Kafka, NATS).
 * Deterministic zero-egress config analysis with four-state honesty, SARIF 2.1.0,
 * Markdown reporting, and Ed25519 DSSE v1 / in-toto Statement v1 attestation.
 */

const fs = require('node:fs'), path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { sha256Hex, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');
const { readRegularFileNoFollow } = require('./safe-fs');

const PREDICATE_TYPE = 'https://gatetest.io/schemas/broker-cache-posture/v1';
const MAX_CONFIG_BYTES = 1024 * 1024;
const MIN_CRED_LEN = 12;
const ENV_PLACEHOLDER_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const WEAK_SECRETS = new Set(['guest', 'admin', 'password', 'changeme', 'secret', 'default', 'root', 'redis', 'rabbitmq', 'kafka', 'nats']);

const defRule = (id, title, remediation) => Object.freeze({ id, severity: 'BLOCKING', title, remediation });
const RULES = Object.freeze({
  'security:redis-unauthenticated-or-exposed': defRule('security:redis-unauthenticated-or-exposed', 'Redis is exposed or lacks authentication and TLS protection', 'Enable protected-mode yes, restrict bind addresses, configure requirepass or aclfile, and enable tls-port.'),
  'tls-security:broker-tls-disabled': defRule('tls-security:broker-tls-disabled', 'Broker disables TLS transport encryption or peer verification', 'Use SSL/SASL_SSL listeners in Kafka, listeners.ssl with verify_peer in RabbitMQ, and a tls block in NATS.'),
  'auth-bypass:broker-default-guest-or-no-auth': defRule('auth-bypass:broker-default-guest-or-no-auth', 'Broker permits default guest, fallback allow-all ACLs, or unauthenticated clients', 'Keep RabbitMQ loopback_users.guest enabled, set Kafka allow.everyone.if.no.acl.found=false, and configure NATS authorization/accounts.'),
  'security:broker-weak-credential': defRule('security:broker-weak-credential', 'Broker configuration embeds a weak or default credential', 'Replace default or short (< 12 char) credentials with high-entropy secrets injected via a secrets manager.'),
});

const stripQuotes = (s) => { const t = String(s || '').trim(); return t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'")) ? t.slice(1, -1) : t; };
const isWeakSecret = (raw) => { const v = stripQuotes(raw); return !ENV_PLACEHOLDER_RE.test(v) && (v.length < MIN_CRED_LEN || WEAK_SECRETS.has(v.toLowerCase())); };
const makeFinding = (rule, broker, file, line, message) => ({ rule, severity: RULES[rule].severity, broker, file, line: Math.max(1, line || 1), message, remediation: RULES[rule].remediation });

function detectBrokerType(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (/^redis.*\.conf$/.test(base)) return 'redis';
  if (/^rabbitmq.*\.conf$/.test(base)) return 'rabbitmq';
  if (base === 'server.properties' || /^.*kafka.*\.properties$/.test(base)) return 'kafka';
  if (/^nats.*\.conf$/.test(base)) return 'nats';
  return null;
}

const normDarwin = (p) => (typeof p === 'string' && p.trim() && !p.includes('\0') ? ((r) => (process.platform === 'darwin' && /^\/(?:tmp|var|etc)(?:\/|$)/.test(r) ? `/private${r}` : r))(path.resolve(p)) : p);
const pickRoot = (a) => (a === null || a === undefined ? null : (typeof a === 'object' && !Array.isArray(a) ? ((k) => (k ? (a[k] === null ? '' : normDarwin(a[k])) : null))(['rootReal', 'realRoot', 'rootDir'].find((k) => Object.prototype.hasOwnProperty.call(a, k) && a[k] !== undefined)) : normDarwin(a)));

function readRegularNoFollow(filePath, rootReal = null, maxBytes = MAX_CONFIG_BYTES) {
  const cap = rootReal && typeof rootReal === 'object' && !Array.isArray(rootReal) && rootReal.maxBytes !== undefined ? rootReal.maxBytes : maxBytes;
  const r = readRegularFileNoFollow(normDarwin(filePath), cap, pickRoot(rootReal));
  if (r.ok) return { ok: true, content: r.content, bytes: r.bytes, sha256: sha256Hex(r.buffer) };
  const errs = { 'symlink-refused': ['SYMLINK_REJECTED', 'Symlink rejected (O_NOFOLLOW)'], 'not-regular-file': ['NOT_A_FILE', 'Target path is not a regular file'], 'file-too-large': ['FILE_TOO_LARGE', `File exceeds ${cap} byte ceiling`], 'path-escape-refused': ['PATH_ESCAPE', 'Resolved path escapes target root'] };
  const [code, reason] = Object.prototype.hasOwnProperty.call(errs, r.reason) ? errs[r.reason] : [r.code || 'READ_ERROR', r.reason || 'Unreadable file'];
  return { ok: false, code, reason };
}

function collectBrokerFiles(targetPath) {
  const abs = path.resolve(targetPath || '.');
  let lst;
  try { lst = fs.lstatSync(abs); } catch (err) {
    return { ok: false, rootReal: null, entries: [], notChecked: [{ path: abs, code: (err && err.code) || 'MISSING_TARGET', reason: 'Target path does not exist or is unreadable' }] };
  }
  if (lst.isSymbolicLink()) return { ok: false, rootReal: null, entries: [], notChecked: [{ path: path.basename(abs), code: 'SYMLINK_REJECTED', reason: 'Symlink target rejected (O_NOFOLLOW)' }] };
  if (lst.isFile()) {
    const broker = detectBrokerType(abs);
    return { ok: true, rootReal: null, entries: broker ? [{ absPath: abs, relPath: path.basename(abs), broker }] : [], notChecked: [] };
  }
  if (!lst.isDirectory()) return { ok: false, rootReal: null, entries: [], notChecked: [{ path: abs, code: 'NOT_A_DIR', reason: 'Target is neither a file nor directory' }] };

  const rootReal = fs.realpathSync(abs), entries = [], notChecked = [];
  const walk = (dir, ancestors) => {
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch (err) {
      notChecked.push({ path: ancestors.join('/') || '.', code: (err && err.code) || 'READDIR_ERROR', reason: 'Unreadable directory' });
      return;
    }
    for (const entry of items) {
      const full = path.join(dir, entry.name), rel = [...ancestors, entry.name].join('/');
      if (entry.isSymbolicLink()) {
        if (detectBrokerType(entry.name)) notChecked.push({ path: rel, code: 'SYMLINK_REJECTED', reason: 'Symlink config rejected (O_NOFOLLOW)' });
      } else if (entry.isDirectory()) {
        if (!isExcludedDirAt(ancestors, entry.name)) walk(full, [...ancestors, entry.name]);
      } else if (entry.isFile()) {
        const broker = detectBrokerType(entry.name);
        if (broker) entries.push({ absPath: full, relPath: rel, broker });
      }
    }
  };
  walk(rootReal, []);
  return { ok: true, rootReal, entries, notChecked };
}

function auditRedis(content, file) {
  const findings = [], lines = content.split(/\r?\n/);
  let exposedLine = 0, hasAuth = false, hasTlsPort = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Za-z0-9_-]+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase(), rawVal = m[2].replace(/\s+#.*$/, '').trim(), ln = i + 1;
    if (key === 'protected-mode' && stripQuotes(rawVal).toLowerCase() === 'no') {
      findings.push(makeFinding('security:redis-unauthenticated-or-exposed', 'redis', file, ln, 'Redis disables protected-mode (protected-mode no)'));
    } else if (key === 'bind') {
      if (rawVal.split(/\s+/).map(stripQuotes).some((a) => a === '0.0.0.0' || a === '*' || a === '::' || a === '-::*')) exposedLine = exposedLine || ln;
    } else if (key === 'requirepass') {
      hasAuth = true;
      if (isWeakSecret(rawVal)) findings.push(makeFinding('security:broker-weak-credential', 'redis', file, ln, 'Redis requirepass uses a weak or short (< 12 char) credential'));
    } else if (key === 'aclfile' && stripQuotes(rawVal).length > 0) hasAuth = true;
    else if (key === 'tls-port' && Number(stripQuotes(rawVal)) > 0) hasTlsPort = true;
  }
  if (exposedLine && !hasAuth) findings.push(makeFinding('security:redis-unauthenticated-or-exposed', 'redis', file, exposedLine, 'Redis binds wildcard network interface without requirepass or aclfile'));
  if (exposedLine && !hasTlsPort) findings.push(makeFinding('security:redis-unauthenticated-or-exposed', 'redis', file, exposedLine, 'Exposed Redis listener does not enable tls-port'));
  return findings;
}

function auditRabbitMq(content, file) {
  const findings = [], lines = content.split(/\r?\n/);
  let tcpLine = 0, hasSslListener = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/#.*$/, '').trim(), eq = line.indexOf('=');
    if (!line || eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase(), val = stripQuotes(line.slice(eq + 1).trim()), ln = i + 1;
    if (key === 'ssl_options.verify' && val.toLowerCase() === 'verify_none') {
      findings.push(makeFinding('tls-security:broker-tls-disabled', 'rabbitmq', file, ln, 'RabbitMQ disables TLS certificate verification (ssl_options.verify = verify_none)'));
    } else if ((key === 'listeners.tcp' || key.startsWith('listeners.tcp.')) && val.toLowerCase() !== 'none') tcpLine = tcpLine || ln;
    else if ((key === 'listeners.ssl' || key.startsWith('listeners.ssl.')) && val.toLowerCase() !== 'none') hasSslListener = true;
    else if (key === 'loopback_users.guest' && ['false', 'off', '0'].includes(val.toLowerCase())) {
      findings.push(makeFinding('auth-bypass:broker-default-guest-or-no-auth', 'rabbitmq', file, ln, 'RabbitMQ exposes default guest account remotely (loopback_users.guest = false)'));
    } else if (key === 'default_pass' && isWeakSecret(val)) {
      findings.push(makeFinding('security:broker-weak-credential', 'rabbitmq', file, ln, 'RabbitMQ default_pass uses a weak or short (< 12 char) credential'));
    }
  }
  if (tcpLine && !hasSslListener) findings.push(makeFinding('tls-security:broker-tls-disabled', 'rabbitmq', file, tcpLine, 'RabbitMQ exposes plaintext listeners.tcp without listeners.ssl'));
  return findings;
}

function auditKafka(content, file) {
  const findings = [], lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim(), sep = raw.indexOf('=');
    if (!raw || raw.startsWith('#') || raw.startsWith('!') || sep <= 0) continue;
    const key = raw.slice(0, sep).trim().toLowerCase(), val = raw.slice(sep + 1).trim(), ln = i + 1;
    if (key === 'listeners' && /(?:^|[,;\s])(?:SASL_)?PLAINTEXT:\/\//i.test(val)) {
      findings.push(makeFinding('tls-security:broker-tls-disabled', 'kafka', file, ln, 'Kafka listeners include unencrypted PLAINTEXT:// endpoint'));
    } else if (key === 'listener.security.protocol.map' && /:(?:SASL_)?PLAINTEXT\b/i.test(val)) {
      findings.push(makeFinding('tls-security:broker-tls-disabled', 'kafka', file, ln, 'Kafka listener.security.protocol.map permits PLAINTEXT transport'));
    } else if (key === 'allow.everyone.if.no.acl.found' && stripQuotes(val).toLowerCase() === 'true') {
      findings.push(makeFinding('auth-bypass:broker-default-guest-or-no-auth', 'kafka', file, ln, 'Kafka allows all principals when no ACL exists (allow.everyone.if.no.acl.found=true)'));
    } else if ((key === 'ssl.keystore.password' || key === 'ssl.key.password') && isWeakSecret(val)) {
      findings.push(makeFinding('security:broker-weak-credential', 'kafka', file, ln, `Kafka ${key} uses a weak or short (< 12 char) credential`));
    }
  }
  return findings;
}

function auditNats(content, file) {
  const findings = [], lines = content.split(/\r?\n/), stripped = [];
  for (let i = 0; i < lines.length; i += 1) {
    const clean = lines[i].replace(/(?:#|\/\/).*$/, '').trim();
    stripped.push(clean);
    const cred = /^(token|password)\s*[:=]\s*(.+?)\s*;?$/i.exec(clean);
    if (cred && isWeakSecret(cred[2])) findings.push(makeFinding('security:broker-weak-credential', 'nats', file, i + 1, `NATS ${cred[1].toLowerCase()} uses a weak or short (< 12 char) credential`));
  }
  const joined = stripped.join('\n');
  if (!/\btls\s*[:=]?\s*\{/i.test(joined)) findings.push(makeFinding('tls-security:broker-tls-disabled', 'nats', file, 1, 'NATS configuration lacks a tls {} transport encryption block'));
  if (!/\b(?:authorization|accounts)\s*[:=]?\s*\{/i.test(joined)) findings.push(makeFinding('auth-bypass:broker-default-guest-or-no-auth', 'nats', file, 1, 'NATS configuration lacks an authorization {} or accounts {} block'));
  return findings;
}

const AUDITORS = Object.freeze({ redis: auditRedis, rabbitmq: auditRabbitMq, kafka: auditKafka, nats: auditNats });

function auditBrokerCachePosture(targetPath, opts = {}) {
  const disc = collectBrokerFiles(targetPath), files = [], findings = [], notChecked = [...disc.notChecked];
  const counts = { redis: 0, rabbitmq: 0, kafka: 0, nats: 0 };
  for (const item of disc.entries) {
    const res = readRegularNoFollow(item.absPath, disc.rootReal);
    if (!res.ok) { notChecked.push({ path: item.relPath, code: res.code, reason: res.reason }); continue; }
    files.push({ path: item.relPath, broker: item.broker, bytes: res.bytes, sha256: res.sha256 });
    counts[item.broker] += 1;
    findings.push(...AUDITORS[item.broker](res.content, item.relPath));
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  const blocking = findings.filter((f) => f.severity === 'BLOCKING').length;
  const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  let status = 'PASSED', reason = `Audited ${files.length} broker/cache config file(s) with 0 blocking and 0 advisory findings`;
  if (files.length === 0 || (notChecked.length > 0 && blocking === 0)) {
    status = 'NOT CHECKED';
    reason = notChecked.length > 0 ? `Incomplete audit: ${notChecked.length} target(s) unreadable or symlink-rejected` : 'No Redis, RabbitMQ, Kafka, or NATS configuration files found';
  } else if (blocking > 0) { status = 'BLOCKED'; reason = `Detected ${blocking} blocking broker/cache security finding(s)`; }
  else if (advisory > 0) { status = 'ADVISORY'; reason = `Detected ${advisory} advisory broker/cache security finding(s)`; }
  return {
    schemaVersion: '1.0.0', predicateType: PREDICATE_TYPE, generatedAt: opts.generatedAt || new Date().toISOString(),
    target: path.basename(path.resolve(targetPath || '.')), status, reason,
    summary: { filesAudited: files.length, ...counts, blocking, advisory }, files, findings, notChecked,
  };
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# GateTest Broker & Cache Security Posture Report', '',
    `- **Status:** \`${report.status}\``, `- **Reason:** ${report.reason}`,
    `- **Files Audited:** ${s.filesAudited} (Redis: ${s.redis}, RabbitMQ: ${s.rabbitmq}, Kafka: ${s.kafka}, NATS: ${s.nats})`,
    `- **Findings:** ${s.blocking} blocking, ${s.advisory} advisory`, '',
  ];
  if (report.findings.length) {
    lines.push('## Findings', '', '| Severity | Broker | Rule | Location | Message |', '| --- | --- | --- | --- | --- |');
    for (const f of report.findings) lines.push(`| ${f.severity} | ${f.broker} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message} |`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

const formatSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest Broker & Cache Posture Auditor', informationUri: 'https://gatetest.io', rules: Object.values(RULES).map((r) => ({ id: r.id, shortDescription: { text: r.title }, help: { text: r.remediation }, defaultConfiguration: { level: r.severity === 'BLOCKING' ? 'error' : 'warning' } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.severity === 'BLOCKING' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }] })),
  }],
});

const signDsse = (report, privateKeyPem, opts = {}) => signDsseStatement(report, privateKeyPem, { predicateType: PREDICATE_TYPE, defaultSubjectName: 'broker-cache-posture', keyId: opts.keyId });
const verifyDsse = (envelope, publicKeyPem) => {
  const res = verifyDsseStatement(envelope, publicKeyPem, { predicateType: PREDICATE_TYPE, requireKeyIdMatch: false, requireStatus: true });
  return res.ok ? { ...res, reportStatus: res.report.status } : res;
};

module.exports = { PREDICATE_TYPE, RULES, detectBrokerType, readRegularNoFollow, auditBrokerCachePosture, formatMarkdown, formatSarif, signDsse, verifyDsse };
