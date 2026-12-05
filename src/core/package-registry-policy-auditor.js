'use strict';

/**
 * Sovereign Offline Polyglot Package-Registry & Dependency-Confusion Config Auditor.
 * Audits .npmrc, .yarnrc.yml, pip.conf/pip.ini, NuGet.Config, and Maven settings.xml
 * with O_NOFOLLOW bounded reads, four-state honesty, SARIF 2.1.0, Markdown, and Ed25519 DSSE v1.
 */

const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const PREDICATE_TYPE = 'https://gatetest.io/schemas/package-registry-policy/v1';
const MAX_CONFIG_BYTES = 512 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const ENV_PLACEHOLDER_RE = /^(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%)$/;
const MAVEN_ENCRYPTED_RE = /^\{[A-Za-z0-9+/=\\-]+\}$/;
const EMBEDDED_CREDS_RE = /^https?:\/\/([^/\s@:]+):([^/\s@]+)@/i;
const NPM_CRED_KEY_RE = /(?:^|:)(?:_authToken|_auth|_password|password)$/i;

const defRule = (id, name, severity, title, remediation) => Object.freeze({ id, name, severity, title, remediation });
const RULES = Object.freeze({
  'security:registry-plaintext-token': defRule('security:registry-plaintext-token', 'RegistryPlaintextToken', 'BLOCKED', 'Plaintext credential stored in package registry configuration', 'Replace literal tokens or passwords with environment variable placeholders or encrypted credential stores.'),
  'tls-security:registry-cleartext-or-tls-disabled': defRule('tls-security:registry-cleartext-or-tls-disabled', 'RegistryCleartextOrTlsDisabled', 'BLOCKED', 'Cleartext HTTP registry or disabled TLS verification detected', 'Use HTTPS registry endpoints and keep strict TLS certificate verification enabled.'),
  'dependencies:registry-dependency-confusion': defRule('dependencies:registry-dependency-confusion', 'RegistryDependencyConfusion', 'BLOCKED', 'Multi-source registry configuration exposed to dependency confusion', 'Route private packages through a single private index proxy or enforce explicit packageSourceMapping.'),
  'dependencies:npm-scripts-unrestricted': defRule('dependencies:npm-scripts-unrestricted', 'NpmScriptsUnrestricted', 'ADVISORY', 'Package lifecycle scripts are explicitly enabled in registry config', 'Set ignore-scripts=true in .npmrc or enableScripts: false in .yarnrc.yml for supply-chain defense.'),
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const fail = (reason, status = 'invalid') => ({ ok: false, status, reason });
const addHit = (out, rule, ecosystem, file, line, message) => out.push({ rule, severity: RULES[rule].severity, ecosystem, file, line, message, remediation: RULES[rule].remediation });
const unquote = (val) => { const s = String(val || '').trim(); return s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'")) ? s.slice(1, -1) : s; };
const isEnvPlaceholder = (val) => ENV_PLACEHOLDER_RE.test(String(val || '').trim());
const stripXmlComments = (text) => String(text || '').replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
const lineAt = (text, idx) => text.slice(0, idx).split('\n').length;
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
};
const isLoopbackHost = (raw) => {
  const h = String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split(':')[0];
  return h === 'localhost' || h === '::1' || h === '127.0.0.1' || /^127\.\d+\.\d+\.\d+$/.test(h);
};
function isInsecureHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!/^http:\/\//i.test(s)) return false;
  try { return !isLoopbackHost(new URL(s).hostname); } catch { return !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(s); /* error-ok: fallback host check */ }
}
const hasEmbeddedCreds = (raw) => { const m = EMBEDDED_CREDS_RE.exec(String(raw || '').trim()); return Boolean(m && m[2] && !isEnvPlaceholder(m[2])); };

function classifyConfigFile(baseName) {
  const lower = String(baseName || '').toLowerCase();
  if (lower === '.npmrc') return { ecosystem: 'npm', kind: 'npmrc' };
  if (lower === '.yarnrc.yml') return { ecosystem: 'npm', kind: 'yarnrc' };
  if (lower === 'pip.conf' || lower === 'pip.ini') return { ecosystem: 'pip', kind: 'pip' };
  if (lower === 'nuget.config') return { ecosystem: 'nuget', kind: 'nuget' };
  if (lower === 'settings.xml') return { ecosystem: 'maven', kind: 'maven' };
  return null;
}

function parseXmlAttrs(rawAttrs) {
  const attrs = {};
  for (const m of String(rawAttrs || '').matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
  return attrs;
}

function readTextSafe(filePath, opts = {}) {
  const maxBytes = opts.maxBytes || MAX_CONFIG_BYTES;
  let fd;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (err) {
    const sym = err && (err.code === 'ELOOP' || err.code === 'EMLINK');
    return { ok: false, code: sym ? 'SYMLINK_REJECTED' : (err && err.code) || 'READ_ERROR', reason: sym ? 'Symlink rejected (O_NOFOLLOW)' : (err && err.message) || 'Unreadable file' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', reason: 'Target path is not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${maxBytes} byte limit` };
    if (opts.rootReal) {
      const real = fs.realpathSync(filePath);
      if (real !== opts.rootReal && !real.startsWith(`${opts.rootReal}${path.sep}`)) return { ok: false, code: 'PATH_ESCAPE', reason: 'Resolved path escapes target root' };
    }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) { return { ok: false, code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable file' }; }
  finally { try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd cleanup */ } }
}

function auditNpmrc(content, file, out) {
  const lines = String(content || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim(), lineNo = i + 1;
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim(), val = unquote(trimmed.slice(eq + 1)), lower = key.toLowerCase();
    if (NPM_CRED_KEY_RE.test(key) && val && !isEnvPlaceholder(val)) addHit(out, 'security:registry-plaintext-token', 'npm', file, lineNo, `Plaintext credential in .npmrc key "${key}" (redacted)`);
    else if (hasEmbeddedCreds(val)) addHit(out, 'security:registry-plaintext-token', 'npm', file, lineNo, `Plaintext credential embedded in .npmrc URL for "${key}" (redacted)`);
    if (lower === 'strict-ssl' && /^(?:false|0)$/i.test(val)) addHit(out, 'tls-security:registry-cleartext-or-tls-disabled', 'npm', file, lineNo, 'TLS certificate verification disabled via strict-ssl=false');
    if (isInsecureHttpUrl(val)) addHit(out, 'tls-security:registry-cleartext-or-tls-disabled', 'npm', file, lineNo, `Cleartext HTTP registry URL configured for "${key}"`);
    if (lower === 'ignore-scripts' && /^(?:false|0)$/i.test(val)) addHit(out, 'dependencies:npm-scripts-unrestricted', 'npm', file, lineNo, 'Lifecycle scripts explicitly enabled via ignore-scripts=false');
  }
}

function auditYarnrc(content, file, out) {
  const lines = String(content || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim(), lineNo = i + 1;
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(trimmed);
    if (!m) continue;
    const key = m[1], raw = m[2].trim(), val = (raw[0] === '"' || raw[0] === "'") ? unquote(raw) : raw.replace(/\s+#.*$/, '').trim(), lower = key.toLowerCase();
    if ((lower === 'npmauthtoken' || lower === 'npmauthident') && val && !isEnvPlaceholder(val)) addHit(out, 'security:registry-plaintext-token', 'npm', file, lineNo, `Plaintext credential in .yarnrc.yml key "${key}" (redacted)`);
    else if (hasEmbeddedCreds(val)) addHit(out, 'security:registry-plaintext-token', 'npm', file, lineNo, `Plaintext credential embedded in .yarnrc.yml URL for "${key}" (redacted)`);
    if (lower === 'enablestrictssl' && /^false$/i.test(val)) addHit(out, 'tls-security:registry-cleartext-or-tls-disabled', 'npm', file, lineNo, 'TLS certificate verification disabled via enableStrictSsl: false');
    if ((lower === 'npmregistryserver' || lower === 'npmpublishregistry') && isInsecureHttpUrl(val)) addHit(out, 'tls-security:registry-cleartext-or-tls-disabled', 'npm', file, lineNo, `Cleartext HTTP registry configured via ${key}`);
    if (lower === 'enablescripts' && /^true$/i.test(val)) addHit(out, 'dependencies:npm-scripts-unrestricted', 'npm', file, lineNo, 'Yarn lifecycle scripts explicitly enabled via enableScripts: true');
  }
}

function auditPip(content, file, out) {
  const lines = String(content || '').split(/\r?\n/);
  let curKey = '', flaggedExtra = false;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i], trimmed = raw.trim(), lineNo = i + 1;
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) { curKey = ''; continue; }
    let key = curKey, val = trimmed;
    const eq = trimmed.indexOf('='), colon = trimmed.indexOf(':'), scheme = trimmed.indexOf('://');
    if (eq > 0 && !/^\s/.test(raw)) { key = trimmed.slice(0, eq).trim().toLowerCase(); val = trimmed.slice(eq + 1).trim(); curKey = key; }
    else if (colon > 0 && (scheme === -1 || colon < scheme) && !/^\s/.test(raw)) { key = trimmed.slice(0, colon).trim().toLowerCase(); val = trimmed.slice(colon + 1).trim(); curKey = key; }
    else if (!/^\s/.test(raw) || !curKey) { curKey = ''; continue; }
    const tokens = val.split(/\s+/).filter(Boolean);
    if (key === 'extra-index-url' && tokens.length > 0 && !flaggedExtra) {
      flaggedExtra = true;
      addHit(out, 'dependencies:registry-dependency-confusion', 'pip', file, lineNo, 'pip extra-index-url mixes public and private package indexes');
    }
    if (key === 'index-url' || key === 'extra-index-url' || key === 'find-links') {
      for (const tok of tokens) {
        if (hasEmbeddedCreds(tok)) addHit(out, 'security:registry-plaintext-token', 'pip', file, lineNo, `Plaintext credential embedded in pip ${key} URL (redacted)`);
        if (isInsecureHttpUrl(tok)) addHit(out, 'tls-security:registry-cleartext-or-tls-disabled', 'pip', file, lineNo, `Cleartext HTTP pip index URL configured under ${key}`);
      }
    } else if (key === 'trusted-host') {
      for (const host of tokens) if (!isLoopbackHost(host)) addHit(out, 'tls-security:registry-cleartext-or-tls-disabled', 'pip', file, lineNo, 'TLS verification bypassed via pip trusted-host directive');
    }
  }
}

function auditNuget(content, file, out) {
  const clean = stripXmlComments(content);
  for (const m of clean.matchAll(/<add\b([^>]*)>/gi)) {
    const attrs = parseXmlAttrs(m[1]), lineNo = lineAt(clean, m.index), key = attrs.key || '', val = attrs.value || '';
    if (key.toLowerCase() === 'cleartextpassword' && val && !isEnvPlaceholder(val)) addHit(out, 'security:registry-plaintext-token', 'nuget', file, lineNo, 'NuGet ClearTextPassword configured with literal secret (redacted)');
    else if (hasEmbeddedCreds(val)) addHit(out, 'security:registry-plaintext-token', 'nuget', file, lineNo, 'Plaintext credential embedded in NuGet source URL (redacted)');
    if (String(attrs.allowinsecureconnections || '').toLowerCase() === 'true') addHit(out, 'tls-security:registry-cleartext-or-tls-disabled', 'nuget', file, lineNo, 'NuGet allowInsecureConnections="true" disables transport security');
    if (isInsecureHttpUrl(val)) addHit(out, 'tls-security:registry-cleartext-or-tls-disabled', 'nuget', file, lineNo, 'Cleartext HTTP NuGet package source configured');
  }
  const hasMapping = /<packageSourceMapping\b[^>]*>[\s\S]*?<packageSource\b/i.test(clean);
  for (const block of clean.matchAll(/<packageSources\b[^>]*>([\s\S]*?)<\/packageSources>/gi)) {
    const sources = [...block[1].matchAll(/<add\b[^>]*\bkey\s*=\s*(?:"[^"]+"|'[^']+')/gi)];
    if (sources.length >= 2 && !hasMapping) addHit(out, 'dependencies:registry-dependency-confusion', 'nuget', file, lineAt(clean, block.index), `NuGet defines ${sources.length} package sources without <packageSourceMapping>`);
  }
}

function auditMaven(content, file, out) {
  const clean = stripXmlComments(content);
  for (const m of clean.matchAll(/<password\b[^>]*>([\s\S]*?)<\/password>/gi)) {
    const val = m[1].trim();
    if (val && !isEnvPlaceholder(val) && !MAVEN_ENCRYPTED_RE.test(val)) addHit(out, 'security:registry-plaintext-token', 'maven', file, lineAt(clean, m.index), 'Plaintext <password> configured in Maven settings.xml (redacted)');
  }
  for (const m of clean.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)) {
    const val = m[1].trim(), lineNo = lineAt(clean, m.index);
    if (hasEmbeddedCreds(val)) addHit(out, 'security:registry-plaintext-token', 'maven', file, lineNo, 'Plaintext credential embedded in Maven <url> (redacted)');
    if (isInsecureHttpUrl(val)) addHit(out, 'tls-security:registry-cleartext-or-tls-disabled', 'maven', file, lineNo, 'Cleartext HTTP Maven repository or mirror URL configured');
  }
}

function auditRegistryContent(content, relPath, explicitKind) {
  const info = explicitKind ? { ecosystem: explicitKind === 'yarnrc' || explicitKind === 'npmrc' ? 'npm' : explicitKind, kind: explicitKind } : classifyConfigFile(path.basename(relPath || ''));
  if (!info) return { ecosystem: null, findings: [] };
  const findings = [];
  const handlers = { npmrc: auditNpmrc, yarnrc: auditYarnrc, pip: auditPip, nuget: auditNuget, maven: auditMaven };
  if (handlers[info.kind]) handlers[info.kind](content, relPath, findings);
  return { ecosystem: info.ecosystem, findings };
}

function discoverRegistryConfigs(targetPath) {
  const abs = path.resolve(targetPath);
  let lst;
  try { lst = fs.lstatSync(abs); } catch (err) {
    return { ok: false, rootReal: null, entries: [], notChecked: [{ path: targetPath, code: (err && err.code) || 'MISSING_TARGET', reason: 'Target path is missing or unreadable' }] };
  }
  if (lst.isSymbolicLink()) return { ok: true, rootReal: null, entries: [{ absPath: abs, relPath: path.basename(abs), info: classifyConfigFile(path.basename(abs)) || { ecosystem: 'npm', kind: 'npmrc' } }], notChecked: [] };
  if (lst.isFile()) { const info = classifyConfigFile(path.basename(abs)); return { ok: true, rootReal: null, entries: info ? [{ absPath: abs, relPath: path.basename(abs), info }] : [], notChecked: [] }; }
  const rootReal = fs.realpathSync(abs), entries = [], notChecked = [];
  const walk = (dir, ancestors) => {
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch (err) { notChecked.push({ path: ancestors.join('/') || '.', code: (err && err.code) || 'READ_ERROR', reason: 'Directory unreadable' }); return; }
    for (const e of items) {
      const full = path.join(dir, e.name), rel = [...ancestors, e.name].join('/');
      if (e.isDirectory()) { if (!isExcludedDirAt(ancestors, e.name)) walk(full, [...ancestors, e.name]); continue; }
      const info = classifyConfigFile(e.name);
      if (info && (e.isFile() || e.isSymbolicLink())) entries.push({ absPath: full, relPath: rel, info });
    }
  };
  walk(rootReal, []);
  return { ok: true, rootReal, entries, notChecked };
}

function auditPackageRegistryPolicy(targetOrOpts, maybeOpts = {}) {
  const opts = typeof targetOrOpts === 'string' ? { ...maybeOpts, target: targetOrOpts } : (targetOrOpts || {});
  const disc = discoverRegistryConfigs(opts.target || '.'), files = [], findings = [], notChecked = [...disc.notChecked];
  const counts = { npm: 0, pip: 0, nuget: 0, maven: 0 };
  for (const item of disc.entries) {
    const read = readTextSafe(item.absPath, { rootReal: disc.rootReal, maxBytes: opts.maxBytes });
    if (!read.ok) { notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    const res = auditRegistryContent(read.content, item.relPath, item.info.kind);
    counts[item.info.ecosystem] += 1;
    files.push({ path: item.relPath, ecosystem: item.info.ecosystem, sha256: read.sha256, bytes: read.bytes });
    findings.push(...res.findings);
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length, advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  let status = 'PASSED', reason = `Audited ${files.length} package-registry config(s) with 0 blocking and 0 advisory findings`;
  if (files.length === 0 || (notChecked.length > 0 && blocking === 0)) {
    status = 'NOT CHECKED';
    reason = notChecked.length > 0 ? `Incomplete audit: ${notChecked.length} target(s) unreadable or symlink-rejected` : 'No package registry configuration files discovered';
  } else if (blocking > 0) { status = 'BLOCKED'; reason = `Detected ${blocking} blocking package-registry security finding(s)`; }
  else if (advisory > 0) { status = 'ADVISORY'; reason = `Detected ${advisory} advisory package-registry hardening finding(s)`; }
  return {
    schemaVersion: '1.0.0', predicateType: PREDICATE_TYPE, generatedAt: opts.generatedAt || new Date().toISOString(),
    target: path.basename(path.resolve(opts.target || '.')), status, reason, files, findings, notChecked,
    summary: { filesAudited: files.length, npmConfigs: counts.npm, pipConfigs: counts.pip, nugetConfigs: counts.nuget, mavenConfigs: counts.maven, blocking, advisory },
  };
}

function formatMarkdown(report) {
  const s = report.summary, lines = [
    '# GateTest Package-Registry Policy Audit', '', `- **Status:** \`${report.status}\``, `- **Reason:** ${report.reason}`,
    `- **Configs Audited:** ${s.filesAudited} (npm: ${s.npmConfigs}, pip: ${s.pipConfigs}, nuget: ${s.nugetConfigs}, maven: ${s.mavenConfigs})`,
    `- **Findings:** ${s.blocking} blocking, ${s.advisory} advisory`, '',
  ];
  if ((report.findings || []).length) lines.push('## Findings', '', '| Severity | Rule | Location | Message |', '| --- | --- | --- | --- |', ...report.findings.map((f) => `| ${f.severity} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message} |`), '');
  return lines.join('\n');
}

const formatSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest Package-Registry Policy Auditor', informationUri: 'https://gatetest.io', rules: Object.values(RULES).map((r) => ({ id: r.id, name: r.name, shortDescription: { text: r.title }, help: { text: r.remediation }, defaultConfiguration: { level: r.severity === 'BLOCKED' ? 'error' : 'warning' } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.severity === 'BLOCKED' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: Math.max(1, f.line || 1) } } }] })),
  }],
});

function signDsse(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const subjects = (report.files || []).length ? report.files.map((f) => ({ name: f.path, digest: { sha256: f.sha256 } })) : [{ name: report.target || 'package-registry', digest: { sha256: sha256Hex(canonicalJson(report)) } }];
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: subjects, predicateType: PREDICATE_TYPE, predicate: report };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsse(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('Invalid DSSE envelope');
  if (!publicKeyPem) return fail('No public key provided', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType: ${envelope.payloadType}`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('Malformed base64 DSSE payload');
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Missing DSSE signatures');
  let pubKey;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`); }
  catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.find((e) => {
    const sigBuf = e && decodeStrictBase64(e.sig);
    if (!sigBuf || sigBuf.length !== 64) return false;
    try { return crypto.verify(null, pae, pubKey, sigBuf); } catch { return false; /* error-ok: signature rejected */ }
  });
  if (!matched) return fail('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PREDICATE_TYPE) return fail('Statement type or predicateType mismatch');
  const report = statement.predicate;
  if (!report || typeof report.status !== 'string') return fail('Statement missing audit status');
  return { ok: true, status: 'verified', reportStatus: report.status, keyId: matched.keyid || keyIdForPublicKey(pubKey), statement, report };
}

module.exports = { PREDICATE_TYPE, RULES, readTextSafe, auditRegistryContent, auditPackageRegistryPolicy, formatMarkdown, formatSarif, signDsse, verifyDsse };
