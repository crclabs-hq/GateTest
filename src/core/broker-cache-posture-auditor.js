'use strict';

/**
 * Offline Message Broker & Cache Security Posture Auditor (Redis, RabbitMQ, Kafka, NATS).
 * Deterministic zero-egress config analysis with four-state honesty, SARIF 2.1.0,
 * Markdown reporting, and Ed25519 DSSE v1 / in-toto Statement v1 attestation.
 */

const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const PREDICATE_TYPE = 'https://gatetest.io/schemas/broker-cache-posture/v1';
const MAX_CONFIG_BYTES = 1024 * 1024;
const MIN_CRED_LEN = 12;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const ENV_PLACEHOLDER_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const WEAK_SECRETS = new Set(['guest', 'admin', 'password', 'changeme', 'secret', 'default', 'root', 'redis', 'rabbitmq', 'kafka', 'nats']);

const defRule = (id, title, remediation) => Object.freeze({ id, severity: 'BLOCKING', title, remediation });
const RULES = Object.freeze({
  'security:redis-unauthenticated-or-exposed': defRule('security:redis-unauthenticated-or-exposed', 'Redis is exposed or lacks authentication and TLS protection', 'Enable protected-mode yes, restrict bind addresses, configure requirepass or aclfile, and enable tls-port.'),
  'tls-security:broker-tls-disabled': defRule('tls-security:broker-tls-disabled', 'Broker disables TLS transport encryption or peer verification', 'Use SSL/SASL_SSL listeners in Kafka, listeners.ssl with verify_peer in RabbitMQ, and a tls block in NATS.'),
  'auth-bypass:broker-default-guest-or-no-auth': defRule('auth-bypass:broker-default-guest-or-no-auth', 'Broker permits default guest, fallback allow-all ACLs, or unauthenticated clients', 'Keep RabbitMQ loopback_users.guest enabled, set Kafka allow.everyone.if.no.acl.found=false, and configure NATS authorization/accounts.'),
  'security:broker-weak-credential': defRule('security:broker-weak-credential', 'Broker configuration embeds a weak or default credential', 'Replace default or short (< 12 char) credentials with high-entropy secrets injected via a secrets manager.'),
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const stripQuotes = (s) => { const t = String(s || '').trim(); return t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'")) ? t.slice(1, -1) : t; };
const isWeakSecret = (raw) => { const v = stripQuotes(raw); return !ENV_PLACEHOLDER_RE.test(v) && (v.length < MIN_CRED_LEN || WEAK_SECRETS.has(v.toLowerCase())); };
const makeFinding = (rule, broker, file, line, message) => ({ rule, severity: RULES[rule].severity, broker, file, line: Math.max(1, line || 1), message, remediation: RULES[rule].remediation });
const fail = (reason, status = 'invalid') => ({ ok: false, status, reason });

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function detectBrokerType(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (/^redis.*\.conf$/.test(base)) return 'redis';
  if (/^rabbitmq.*\.conf$/.test(base)) return 'rabbitmq';
  if (base === 'server.properties' || /^.*kafka.*\.properties$/.test(base)) return 'kafka';
  if (/^nats.*\.conf$/.test(base)) return 'nats';
  return null;
}

function readRegularNoFollow(filePath, rootReal) {
  let fd;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (err) {
    const sym = err && (err.code === 'ELOOP' || err.code === 'EMLINK');
    return { ok: false, code: sym ? 'SYMLINK_REJECTED' : (err && err.code) || 'READ_ERROR', reason: sym ? 'Symlink rejected (O_NOFOLLOW)' : (err && err.message) || 'Unreadable file' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', reason: 'Target path is not a regular file' };
    if (st.size > MAX_CONFIG_BYTES) return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${MAX_CONFIG_BYTES} byte ceiling` };
    if (rootReal) {
      const real = fs.realpathSync(filePath);
      if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) return { ok: false, code: 'PATH_ESCAPE', reason: 'Resolved path escapes target root' };
    }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) {
    return { ok: false, code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable file' };
  } finally {
    try { fs.closeSync(fd); } catch { /* error-ok: best-effort descriptor close */ }
  }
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

function signDsse(report, privateKeyPem, opts = {}) {
  if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const subjects = (report.files || []).length ? report.files.map((f) => ({ name: f.path, digest: { sha256: f.sha256 } })) : [{ name: report.target || 'broker-cache-posture', digest: { sha256: sha256Hex(canonicalJson(report)) } }];
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: subjects, predicateType: PREDICATE_TYPE, predicate: report };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: opts.keyId || keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsse(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('Invalid DSSE envelope');
  if (!publicKeyPem) return fail('No Ed25519 public key provided', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType: ${envelope.payloadType}`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('Malformed base64 DSSE payload');
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Missing DSSE signatures');
  let pubKey;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`); }
  catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.find((s) => {
    const sigBuf = s && decodeStrictBase64(s.sig);
    if (!sigBuf || sigBuf.length !== 64) return false;
    try { return crypto.verify(null, pae, pubKey, sigBuf); } catch { return false; /* error-ok: signature rejected */ }
  });
  if (!matched) return fail('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PREDICATE_TYPE || !statement.predicate || typeof statement.predicate.status !== 'string') return fail('Statement type, predicateType, or status mismatch');
  return { ok: true, status: 'verified', keyId: matched.keyid || keyIdForPublicKey(pubKey), reportStatus: statement.predicate.status, statement, report: statement.predicate };
}

module.exports = { PREDICATE_TYPE, RULES, detectBrokerType, readRegularNoFollow, auditBrokerCachePosture, formatMarkdown, formatSarif, signDsse, verifyDsse };
