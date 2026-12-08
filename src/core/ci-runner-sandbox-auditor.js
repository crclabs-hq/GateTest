'use strict';
/**
 * Sovereign Offline Self-Hosted CI Runner & Build-Sandbox Isolation Auditor.
 * Audits GitLab Runner config.toml, Forgejo/Actions/Woodpecker runner YAML/JSON,
 * and Buildkite agent configs with O_NOFOLLOW bounded reads, four-state honesty,
 * SARIF 2.1.0 + Markdown reports, and Ed25519 DSSE v1 attestations.
 */
const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { parseYamlDocuments } = require('./k8s-yaml-parse');
const { isExcludedDirAt } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const SCHEMA = 'https://gatetest.io/schemas/ci-runner-sandbox-audit/v1';
const PREDICATE_TYPE = 'https://gatetest.io/attestation/ci-runner-sandbox/v1';
const MAX_CONFIG_BYTES = 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const TOKEN_KEYS = new Set(['token', 'registration_token', 'runner_token', 'auth_token', 'agent_token', 'access_token']);
const URL_KEYS = new Set(['url', 'endpoint', 'server', 'instance', 'coordinator', 'forge_url', 'gitlab_url', 'github_url']);
const MOUNT_KEYS = new Set(['volumes', 'mounts', 'binds', 'docker_volumes']);
const CAP_KEYS = new Set(['cap_add', 'capabilities', 'allowed_capabilities']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const defRule = (id, name, severity, title, remediation) => Object.freeze({ id, name, severity, title, remediation });
const RULES = Object.freeze({
  'security:runner-privileged-or-docker-sock': defRule('security:runner-privileged-or-docker-sock', 'RunnerPrivilegedOrDockerSock', 'BLOCKING', 'CI runner enables privileged mode, Docker socket mount, host network, or SYS_ADMIN capability', 'Disable privileged mode, remove /var/run/docker.sock mounts, avoid host networking, and drop SYS_ADMIN.'),
  'security:runner-shell-executor-unisolated': defRule('security:runner-shell-executor-unisolated', 'RunnerShellExecutorUnisolated', 'BLOCKING', 'CI runner uses unisolated shell executor, non-ephemeral mode, or shared host cache mount', 'Use ephemeral rootless containers or microVMs with disable_cache = true and no host / or /tmp mounts.'),
  'security:runner-plaintext-token': defRule('security:runner-plaintext-token', 'RunnerPlaintextToken', 'BLOCKING', 'CI runner config commits a plaintext registration or authentication token', 'Remove literal tokens from config files and inject short-lived credentials via environment or secret store.'),
  'tls-security:runner-tls-disabled': defRule('tls-security:runner-tls-disabled', 'RunnerTlsDisabled', 'BLOCKING', 'CI runner disables TLS verification or uses a plaintext HTTP coordinator endpoint', 'Enable TLS certificate verification and use an https:// coordinator endpoint.'),
});

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const normKey = (k) => String(k || '').trim().toLowerCase().replace(/-/g, '_');
const addFinding = (out, rule, file, line, message) => out.push({ rule, severity: RULES[rule].severity, file, line: Number(line) || 1, message, remediation: RULES[rule].remediation });
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
};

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
      if (real !== opts.rootReal && !real.startsWith(`${opts.rootReal}${path.sep}`)) return { ok: false, code: 'PATH_ESCAPE', reason: 'Resolved path escapes root directory' };
    }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) { return { ok: false, code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable file' }; }
  finally { try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd cleanup */ } }
}

function classifyConfigFile(baseName) {
  const lower = String(baseName || '').toLowerCase();
  if (lower === 'config.toml') return { kind: 'gitlab', requireRunnersHeader: true };
  if (lower.includes('gitlab-runner') && lower.endsWith('.toml')) return { kind: 'gitlab', requireRunnersHeader: false };
  if (lower === 'buildkite-agent.cfg') return { kind: 'cfg', requireRunnersHeader: false };
  if (lower.includes('runner') && (lower.endsWith('.yaml') || lower.endsWith('.yml'))) return { kind: 'yaml', requireRunnersHeader: false };
  if (lower.includes('runner') && lower.endsWith('.json')) return { kind: 'json', requireRunnersHeader: false };
  return null;
}

const isPlaceholderToken = (raw) => {
  const s = String(raw || '').trim();
  return !s || s === '<redacted>' || s === 'REDACTED' || s === 'CHANGEME' || s === 'REPLACE_ME'
    || /^\$\{[A-Za-z0-9_.-]+\}$/.test(s) || /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(s) || /^(?:env|file|vault|secret|ssm|kms):/i.test(s);
};

function isPlaintextRemoteHttp(raw) {
  const s = String(raw || '').trim();
  if (!/^http:\/\//i.test(s)) return false;
  try { const u = new URL(s); return u.protocol === 'http:' && !LOCAL_HOSTS.has(u.hostname.toLowerCase()); }
  catch { /* error-ok: fallback host check for malformed http URL */ return !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(s); }
}

function sanitizeUrlForMessage(raw) {
  try { const u = new URL(String(raw || '').trim()); u.username = ''; u.password = ''; return u.origin + u.pathname; }
  catch { /* error-ok: redact malformed URL */ return 'http://<redacted>'; }
}

const isDockerSockMount = (val) => /(?:^|[:/\\])docker\.sock(?:$|:|\s)/i.test(String(val || ''));
const isSharedHostMount = (val) => {
  const parts = String(val || '').trim().split(':');
  const rawHost = parts.length >= 2 ? parts[0].trim() : '';
  if (!rawHost) return false;
  const host = path.posix.normalize(rawHost);
  return host === '/' || host === '/tmp' || host.startsWith('/tmp/');
};

function evaluateKeyValue(keyRaw, val, line, relPath, state, findings) {
  const key = normKey(keyRaw), strVal = typeof val === 'string' ? val.trim() : '', lowerVal = strVal.toLowerCase();
  if (key === 'privileged' && (val === true || lowerVal === 'true')) addFinding(findings, 'security:runner-privileged-or-docker-sock', relPath, line, 'Runner enables privileged container execution (privileged = true)');
  if ((key === 'network_mode' || key === 'network') && lowerVal === 'host') addFinding(findings, 'security:runner-privileged-or-docker-sock', relPath, line, `Runner enables host network namespace (${keyRaw} = host)`);
  if (key === 'host_network' && (val === true || lowerVal === 'true')) addFinding(findings, 'security:runner-privileged-or-docker-sock', relPath, line, 'Runner enables host_network = true');
  if (CAP_KEYS.has(key) && (Array.isArray(val) ? val : [strVal]).some((c) => /^(?:cap_)?(?:sys_admin|all)$/i.test(String(c || '').trim()))) {
    addFinding(findings, 'security:runner-privileged-or-docker-sock', relPath, line, `Runner adds dangerous Linux capability via ${keyRaw} (SYS_ADMIN/ALL)`);
  }
  if (MOUNT_KEYS.has(key)) {
    for (const item of Array.isArray(val) ? val : [strVal]) {
      if (isDockerSockMount(item)) addFinding(findings, 'security:runner-privileged-or-docker-sock', relPath, line, 'Runner mounts host Docker socket (/var/run/docker.sock)');
      if (isSharedHostMount(item)) state.sharedMounts.push({ line, mount: String(item).split(':')[0] });
    }
  }
  if ((key === 'executor' || key === 'runner_type') && lowerVal === 'shell') addFinding(findings, 'security:runner-shell-executor-unisolated', relPath, line, 'Runner uses unisolated shell executor');
  if ((key === 'ephemeral' || key === 'disconnect_after_job') && (val === false || lowerVal === 'false')) addFinding(findings, 'security:runner-shell-executor-unisolated', relPath, line, `Runner disables ephemeral single-use execution (${keyRaw} = false)`);
  if (key === 'disable_cache' && (val === false || lowerVal === 'false' || val === true || lowerVal === 'true')) state.disableCache = (val === true || lowerVal === 'true');
  if (TOKEN_KEYS.has(key) && typeof val === 'string' && !isPlaceholderToken(val)) addFinding(findings, 'security:runner-plaintext-token', relPath, line, `Hardcoded plaintext runner credential in "${keyRaw}" (<redacted>)`);
  if (key === 'tls_verify' && (val === false || lowerVal === 'false')) addFinding(findings, 'tls-security:runner-tls-disabled', relPath, line, 'Runner disables TLS certificate verification (tls_verify = false)');
  if ((key === 'insecure' || key === 'insecure_skip_verify' || key === 'no_tls_verify') && (val === true || lowerVal === 'true')) addFinding(findings, 'tls-security:runner-tls-disabled', relPath, line, `Runner disables TLS verification (${keyRaw} = true)`);
  if (URL_KEYS.has(key) && isPlaintextRemoteHttp(strVal)) addFinding(findings, 'tls-security:runner-tls-disabled', relPath, line, `Runner connects to remote coordinator over plaintext HTTP (${sanitizeUrlForMessage(strVal)})`);
}

const finalizeBlockState = (state, relPath, findings) => {
  if (state.disableCache !== true) for (const m of state.sharedMounts) addFinding(findings, 'security:runner-shell-executor-unisolated', relPath, m.line, `Runner shares host "${m.mount}" volume with persistent cache enabled`);
};

function parseTomlOrCfgValue(rawVal) {
  const v = rawVal.trim();
  const dq = /^"((?:\\.|[^"\\])*)"(?:\s*#.*)?$/.exec(v);
  if (dq) return dq[1];
  const sq = /^'([^']*)'(?:\s*#.*)?$/.exec(v);
  if (sq) return sq[1];
  if (v.startsWith('[')) {
    const items = [];
    for (const m of v.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'/g)) items.push(m[1] !== undefined ? m[1] : m[2]);
    return items;
  }
  const bare = v.replace(/\s+#.*$/, '').trim();
  return /^true$/i.test(bare) ? true : /^false$/i.test(bare) ? false : bare;
}

function auditTomlOrCfg(content, relPath, requireRunnersHeader, findings) {
  const lines = String(content || '').split(/\r?\n/);
  if (requireRunnersHeader && !lines.some((l) => /^\s*\[\[\s*runners\s*\]\]/.test(l))) return false;
  let state = { disableCache: null, sharedMounts: [] };
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^\[\[\s*runners\s*\]\]/.test(trimmed)) { finalizeBlockState(state, relPath, findings); state = { disableCache: null, sharedMounts: [] }; continue; }
    if (trimmed.startsWith('[')) continue;
    const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    let rawVal = kv[2].trim();
    const startLine = i + 1;
    while (rawVal.startsWith('[') && !rawVal.includes(']') && i + 1 < lines.length) { i += 1; rawVal += ' ' + lines[i].replace(/#.*$/, '').trim(); }
    evaluateKeyValue(kv[1], parseTomlOrCfgValue(rawVal), startLine, relPath, state, findings);
  }
  finalizeBlockState(state, relPath, findings);
  return true;
}

const yamlNodeToValue = (n) => (!n ? null : n.type === 'scalar' ? n.value : n.type === 'seq' ? n.items.map(yamlNodeToValue) : null);

function walkYamlNode(node, relPath, state, findings) {
  if (!node) return;
  if (node.type === 'seq') { for (const item of node.items) walkYamlNode(item, relPath, state, findings); return; }
  if (node.type !== 'map') return;
  for (const [k, v] of Object.entries(node.map)) {
    const line = (v && (v.keyLine || v.line)) || node.line || 1;
    if (v && (v.type === 'scalar' || v.type === 'seq')) evaluateKeyValue(k, yamlNodeToValue(v), line, relPath, state, findings);
    if (v && (v.type === 'map' || v.type === 'seq')) walkYamlNode(v, relPath, state, findings);
  }
}

function auditYaml(content, relPath, findings) {
  for (const doc of parseYamlDocuments(String(content || ''))) {
    const state = { disableCache: null, sharedMounts: [] };
    walkYamlNode(doc, relPath, state, findings);
    finalizeBlockState(state, relPath, findings);
  }
  return true;
}

function auditJson(content, relPath, findings, notChecked) {
  let parsed;
  try { parsed = JSON.parse(String(content || '')); } catch (err) { notChecked.push({ path: relPath, code: 'INVALID_JSON', reason: `Invalid JSON: ${err.message}` }); return false; }
  const state = { disableCache: null, sharedMounts: [] };
  const walk = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) { for (const item of obj) walk(item); return; }
    for (const [k, v] of Object.entries(obj)) {
      if (v === null || typeof v !== 'object' || Array.isArray(v)) evaluateKeyValue(k, v, 1, relPath, state, findings);
      if (v && typeof v === 'object') walk(v);
    }
  };
  walk(parsed);
  finalizeBlockState(state, relPath, findings);
  return true;
}

function discoverRunnerConfigs(targetPath) {
  const abs = path.resolve(targetPath), discovered = [], notChecked = [];
  let lstat;
  try { lstat = fs.lstatSync(abs); } catch (err) { notChecked.push({ path: targetPath, code: (err && err.code) || 'ENOENT', reason: (err && err.message) || 'Target not accessible' }); return { rootReal: null, discovered, notChecked }; }
  if (lstat.isSymbolicLink()) { notChecked.push({ path: targetPath, code: 'SYMLINK_REJECTED', reason: 'Target symlink rejected (O_NOFOLLOW)' }); return { rootReal: null, discovered, notChecked }; }
  if (lstat.isFile()) {
    const meta = classifyConfigFile(path.basename(abs)) || { kind: abs.endsWith('.json') ? 'json' : /\.ya?ml$/i.test(abs) ? 'yaml' : 'gitlab', requireRunnersHeader: false };
    discovered.push({ absPath: abs, relPath: path.basename(abs), ...meta });
    return { rootReal: fs.realpathSync(path.dirname(abs)), discovered, notChecked };
  }
  if (!lstat.isDirectory()) { notChecked.push({ path: targetPath, code: 'NOT_A_FILE', reason: 'Target is neither a regular file nor directory' }); return { rootReal: null, discovered, notChecked }; }
  const rootReal = fs.realpathSync(abs);
  const walk = (dir, ancestors) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { notChecked.push({ path: path.relative(abs, dir) || '.', code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable directory' }); return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!isExcludedDirAt(ancestors, entry.name)) walk(full, ancestors.concat(entry.name)); }
      else if (entry.isFile()) { const meta = classifyConfigFile(entry.name); if (meta) discovered.push({ absPath: full, relPath: path.relative(abs, full).split(path.sep).join('/'), ...meta }); }
    }
  };
  walk(abs, []);
  return { rootReal, discovered, notChecked };
}

function auditCiRunnerConfigs(targetPath, opts = {}) {
  const { rootReal, discovered, notChecked } = discoverRunnerConfigs(targetPath);
  const files = [], findings = [];
  let gitlabRunners = 0, genericRunners = 0;
  for (const item of discovered) {
    const read = readTextSafe(item.absPath, { rootReal });
    if (!read.ok) { notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    const audited = (item.kind === 'gitlab' || item.kind === 'cfg') ? auditTomlOrCfg(read.content, item.relPath, item.requireRunnersHeader, findings)
      : item.kind === 'yaml' ? auditYaml(read.content, item.relPath, findings) : auditJson(read.content, item.relPath, findings, notChecked);
    if (!audited) continue;
    files.push({ path: item.relPath, kind: item.kind, sha256: read.sha256, bytes: read.bytes });
    if (item.kind === 'gitlab') gitlabRunners += 1; else genericRunners += 1;
  }
  const dedup = [], seen = new Set();
  for (const f of findings) { const key = `${f.rule}|${f.file}|${f.line}|${f.message}`; if (!seen.has(key)) { seen.add(key); dedup.push(f); } }
  dedup.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  const blocking = dedup.filter((f) => f.severity === 'BLOCKING').length, advisory = dedup.filter((f) => f.severity === 'ADVISORY').length;
  const status = files.length === 0 ? 'NOT CHECKED' : blocking > 0 ? 'BLOCKED' : advisory > 0 ? 'ADVISORY' : 'PASSED';
  return { schema: SCHEMA, status, target: path.resolve(targetPath), auditedAt: opts.nowIso || new Date().toISOString(), files, findings: dedup, notChecked, summary: { filesAudited: files.length, gitlabRunners, genericRunners, blocking, advisory } };
}

function formatMarkdown(report) {
  const s = report.summary || {};
  const lines = [
    '# GateTest CI Runner & Build-Sandbox Isolation Audit', '',
    `- **Status:** ${report.status}`,
    `- **Files Audited:** ${s.filesAudited || 0} (GitLab: ${s.gitlabRunners || 0}, Generic: ${s.genericRunners || 0})`,
    `- **Blocking Findings:** ${s.blocking || 0} | **Advisory Findings:** ${s.advisory || 0}`, '',
  ];
  if (!report.findings || report.findings.length === 0) {
    lines.push(report.status === 'NOT CHECKED' ? '_No CI runner configuration files were audited._' : '_No isolation or transport violations detected._');
    return lines.join('\n');
  }
  lines.push('| Severity | Rule | Location | Message |', '| --- | --- | --- | --- |');
  for (const f of report.findings) lines.push(`| ${f.severity} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message} |`);
  return lines.join('\n');
}

const formatSarif = (report) => ({
  version: '2.1.0', $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
  runs: [{
    tool: { driver: { name: 'gatetest-runner-audit', rules: Object.values(RULES).map((r) => ({ id: r.id, name: r.name, shortDescription: { text: r.title }, help: { text: r.remediation } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.severity === 'BLOCKING' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }] })),
  }],
});

function signDsse(report, privateKeyPem) {
  if (!report || typeof report !== 'object' || !privateKeyPem) throw new TypeError('Report object and Ed25519 private key PEM are required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const subjects = (report.files || []).length > 0 ? report.files.map((f) => ({ name: f.path, digest: { sha256: f.sha256 } })) : [{ name: path.basename(report.target || 'target'), digest: { sha256: sha256Hex(canonicalJson(report)) } }];
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: subjects, predicateType: PREDICATE_TYPE, predicate: report }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsse(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || envelope.payloadType !== DSSE_PAYLOAD_TYPE) return { ok: false, status: 'invalid', reason: 'Invalid DSSE v1 envelope' };
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return { ok: false, status: 'invalid', reason: 'Invalid DSSE payload or signatures' };
  let pubKey, expectedKeyId;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return { ok: false, status: 'invalid', reason: 'Public key must be ed25519' }; expectedKeyId = keyIdForPublicKey(pubKey); }
  catch (err) { return { ok: false, status: 'invalid', reason: `Invalid public key: ${err.message}` }; }
  const pae = dssePae(envelope.payloadType, payloadBuf), expBuf = Buffer.from(expectedKeyId, 'utf8');
  const validSig = envelope.signatures.some((e) => {
    if (!e || typeof e.keyid !== 'string') return false;
    const gotBuf = Buffer.from(e.keyid, 'utf8'), sigBuf = decodeStrictBase64(e.sig);
    return gotBuf.length === expBuf.length && crypto.timingSafeEqual(gotBuf, expBuf) && sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf);
  });
  if (!validSig) return { ok: false, status: 'invalid', reason: 'Ed25519 DSSE signature verification failed' };
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return { ok: false, status: 'invalid', reason: `Invalid JSON payload: ${err.message}` }; }
  if (statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PREDICATE_TYPE) return { ok: false, status: 'invalid', reason: 'Unexpected in-toto statement type or predicateType' };
  return { ok: true, status: 'verified', keyid: expectedKeyId, verdict: statement.predicate && statement.predicate.status, statement };
}

module.exports = { SCHEMA, PREDICATE_TYPE, RULES, readTextSafe, discoverRunnerConfigs, auditCiRunnerConfigs, formatMarkdown, formatSarif, signDsse, verifyDsse };
