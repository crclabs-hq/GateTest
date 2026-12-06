'use strict';

/**
 * Offline Observability, OpenTelemetry, Prometheus/Alertmanager, Grafana & Audit-Log
 * Zero-Egress / PII Posture Auditor with four-state honesty, SARIF 2.1.0 & Ed25519 DSSE v1.
 */

const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { parseYamlDocuments } = require('./k8s-yaml-parse');
const { isExcludedDirAt, isAuditNonProdDir } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const OBSERVABILITY_PREDICATE_TYPE = 'https://gatetest.io/schemas/observability-audit-posture/v1';
const MAX_CONFIG_BYTES = 1024 * 1024, MIN_RETENTION_DAYS = 90;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SENSITIVE_FIELD_RE = /(?:^|[^a-z0-9])(authorization|set-cookie|cookie|password|passwd|ssn|credit_card|credit-card|x-api-key)(?:$|[^a-z0-9])/i;
const ENDPOINT_KEY_RE = /^(?:endpoint|url|traces_endpoint|metrics_endpoint|logs_endpoint|webhook_url|api_url|remote_url|otlp_endpoint)$/i;
const CAPTURE_KEY_RE = /^(?:include_headers|capture_headers|headers|headers_to_capture|record_headers|http_headers|fields|log_fields|include_fields|logged_fields|attributes|extract_fields|capture_fields)$/i;
const REDACT_KEY_RE = /^(?:redaction|redact|redact_fields|mask|mask_fields|blocked_values|blocked_keys|censor|scrub|strip_headers|ignored_headers|delete_fields)$/i;
const RETENTION_KEY_RE = /^(?:retention|retention_days|retention_period|retention_time|log_retention|audit_retention|storage_retention|max_age_days|max_age)$/i;
const CONFIG_FILE_RE = /(?:otel.*|collector.*|^prometheus.*|^alertmanager.*)\.ya?ml$|^grafana.*\.ini$|logging.*\.(?:json|ya?ml)$/i;
const LOCAL_SUFFIXES = Object.freeze(['.local', '.localhost', '.internal', '.cluster.local', '.svc', '.lan', '.corp', '.home.arpa']);
const AUTH_KEYS = Object.freeze(['basic_auth', 'bearer_token', 'bearer_token_file', 'authorization', 'oauth2', 'sigv4']);

const defRule = (id, name, severity, title, remediation) => Object.freeze({ id, name, severity, title, remediation });
const RULES = Object.freeze({
  'tls-security:otel-insecure-exporter': defRule('tls-security:otel-insecure-exporter', 'OtelInsecureExporter', 'BLOCKED', 'Observability exporter uses insecure TLS or plaintext HTTP to a non-localhost endpoint', 'Enable verified TLS (insecure: false, insecure_skip_verify: false) and use https:// for non-localhost endpoints.'),
  'security:telemetry-external-egress': defRule('security:telemetry-external-egress', 'TelemetryExternalEgress', 'BLOCKED', 'Telemetry exporter targets a non-local external internet endpoint', 'Route telemetry to a sovereign localhost or cluster-internal collector, or explicitly allowlist the host.'),
  'security:telemetry-pii-unredacted': defRule('security:telemetry-pii-unredacted', 'TelemetryPiiUnredacted', 'BLOCKED', 'Observability pipeline includes sensitive PII/credential fields without redaction', 'Remove sensitive headers/fields from telemetry capture or enforce a redaction processor / mask rule.'),
  'security:observability-auth-disabled': defRule('security:observability-auth-disabled', 'ObservabilityAuthDisabled', 'BLOCKED', 'Observability endpoint or dashboard lacks authentication', 'Disable Grafana anonymous auth and configure basic_auth, bearer_token, authorization, or mTLS on remote endpoints.'),
  'security:audit-log-retention-short': defRule('security:audit-log-retention-short', 'AuditLogRetentionShort', 'ADVISORY', 'Audit log or metric retention is below the 90-day sovereign floor', 'Increase audit/telemetry retention to at least 90 days (e.g. 90d or 365d).'),
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const fail = (reason, status = 'invalid') => ({ ok: false, status, reason });
const makeFinding = (rule, file, line, message) => ({ rule, ruleId: rule, severity: RULES[rule].severity, file, line: Math.max(1, line || 1), message, remediation: RULES[rule].remediation });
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
      if (real !== opts.rootReal && !real.startsWith(`${opts.rootReal}${path.sep}`)) return { ok: false, code: 'PATH_ESCAPE', reason: 'Resolved path escapes root' };
    }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) { return { ok: false, code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable file' }; }
  finally { try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd cleanup */ } }
}

const isAuditdRulesPath = (relPath) => {
  const norm = String(relPath || '').replace(/\\/g, '/'), base = path.posix.basename(norm), parent = path.posix.basename(path.posix.dirname(norm));
  return base.toLowerCase().endsWith('.rules') && (parent.toLowerCase() === 'auditd' || /^audit/i.test(base));
};
const isJournaldConfPath = (relPath) => {
  const norm = String(relPath || '').replace(/\\/g, '/'), base = path.posix.basename(norm).toLowerCase(), parent = path.posix.basename(path.posix.dirname(norm)).toLowerCase();
  return base === 'journald.conf' || (base.endsWith('.conf') && (parent === 'journald' || parent === 'journald.conf.d'));
};
const isObservabilityConfig = (name) => CONFIG_FILE_RE.test(path.basename(String(name || ''))) || isAuditdRulesPath(name) || isJournaldConfPath(name);
const isBoolTrue = (v) => v === true || (typeof v === 'string' && /^(?:true|yes|1)$/i.test(v.trim()));
const lineOf = (n, fb = 1) => (n && (n.keyLine || n.line)) || fb;
const entriesOf = (n) => (n && n.type === 'map' ? Object.entries(n.map) : []);
const itemsOf = (n) => (n && n.type === 'seq' ? n.items : []);
const scalarOf = (n) => (n && n.type === 'scalar' ? n.value : undefined);

function jsonToNode(val, line = 1) {
  if (Array.isArray(val)) return { type: 'seq', line, items: val.map((x) => jsonToNode(x, line)) };
  if (val && typeof val === 'object') {
    const map = Object.create(null);
    for (const [k, v] of Object.entries(val)) map[k] = jsonToNode(v, line);
    return { type: 'map', line, map };
  }
  return { type: 'scalar', line, raw: String(val), value: val, quoted: typeof val === 'string' };
}

function parseEndpoint(raw) {
  const text = String(raw || '').trim();
  if (!text || text.startsWith('/') || text.startsWith('$')) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  try {
    const u = new URL(hasScheme ? text : `http://${text}`), host = (u.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
    return host ? { scheme: hasScheme ? u.protocol.replace(/:$/, '').toLowerCase() : null, host, raw: text } : null;
  } catch { return null; /* error-ok: non-URL scalar ignored */ }
}

const isLoopbackHost = (h) => h === 'localhost' || h === '::1' || h === '0.0.0.0' || /^127\.\d+\.\d+\.\d+$/.test(h) || h.endsWith('.localhost');
function isPrivateOrInternalHost(h) {
  if (isLoopbackHost(h) || !h.includes('.') || LOCAL_SUFFIXES.some((s) => h.endsWith(s))) return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  return Boolean(m && (Number(m[1]) === 10 || (Number(m[1]) === 192 && Number(m[2]) === 168) || (Number(m[1]) === 172 && Number(m[2]) >= 16 && Number(m[2]) <= 31)));
}
const isAllowedHost = (h, allow) => isPrivateOrInternalHost(h) || (allow || []).some((raw) => {
  const p = String(raw || '').trim().toLowerCase();
  return p && (p.startsWith('*.') ? h === p.slice(2) || h.endsWith(p.slice(1)) : h === p);
});

function parseRetentionDays(key, rawVal) {
  if (rawVal === null || rawVal === undefined || typeof rawVal === 'boolean') return null;
  if (typeof rawVal === 'number' && Number.isFinite(rawVal)) return /days$/i.test(key) ? rawVal : null;
  const s = String(rawVal).trim().toLowerCase();
  if (/^\d+(?:\.\d+)?$/.test(s)) return /days$/i.test(key) ? Number(s) : null;
  const m = /^(\d+(?:\.\d+)?)\s*(y|yr|yrs|years?|mo|months?|w|wk|wks|weeks?|d|days?|h|hr|hrs|hours?|m|min|mins|s|sec)$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]), u = m[2];
  return u.startsWith('y') ? n * 365 : u.startsWith('mo') ? n * 30 : u.startsWith('w') ? n * 7 : u.startsWith('d') ? n : u.startsWith('h') ? n / 24 : u.startsWith('m') ? n / 1440 : n / 86400;
}

const hasMtls = (t) => Boolean(t && t.type === 'map' && scalarOf(t.map.cert_file) && scalarOf(t.map.key_file));
const hasEndpointAuth = (n) => Boolean(n && n.type === 'map' && (AUTH_KEYS.some((k) => n.map[k]) || hasMtls(n.map.tls_config) || hasMtls(n.map.tls) || (n.map.http_config && hasEndpointAuth(n.map.http_config))));

function hasDocRedaction(doc) {
  if (!doc || doc.type !== 'map') return false;
  const procs = doc.map.processors;
  if (procs && procs.type === 'map') {
    const redKeys = Object.keys(procs.map).filter((k) => k === 'redaction' || k.startsWith('redaction/'));
    if (redKeys.some((k) => !isBoolTrue(scalarOf(procs.map[k] && procs.map[k].map && procs.map[k].map.allow_all_keys)))) {
      const pipes = doc.map.service && doc.map.service.type === 'map' ? doc.map.service.map.pipelines : null;
      const pipeVals = entriesOf(pipes);
      if (!pipeVals.length || pipeVals.every(([, p]) => p && p.type === 'map' && itemsOf(p.map.processors).some((it) => redKeys.includes(String(scalarOf(it) || ''))))) return true;
    }
  }
  return entriesOf(doc).some(([k, v]) => REDACT_KEY_RE.test(k) && ((v.type === 'seq' && v.items.length > 0) || (v.type === 'map' && Object.keys(v.map).length > 0) || isBoolTrue(scalarOf(v))));
}

function auditNodeTree(doc, relPath, allowHosts, findings) {
  if (!doc || doc.type !== 'map') return 0;
  const isOtel = Boolean(doc.map.exporters || (doc.map.service && doc.map.service.type === 'map' && doc.map.service.map.pipelines));
  const redacted = hasDocRedaction(doc);
  function visit(node, keyPath, inOtelRecv, inRedact) {
    if (!node) return;
    if (node.type === 'seq') { for (const it of node.items) visit(it, keyPath, inOtelRecv, inRedact); return; }
    if (node.type !== 'map') return;
    const isDel = /^(?:delete|hash|redact|mask)$/i.test(String(scalarOf(node.map.action) || ''));
    for (const [k, v] of entriesOf(node)) {
      const kl = k.toLowerCase(), nextPath = [...keyPath, k], label = nextPath.join('.');
      const otelRecv = inOtelRecv || (isOtel && keyPath.length === 0 && kl === 'receivers');
      const redactCtx = inRedact || REDACT_KEY_RE.test(k) || isDel;
      if ((kl === 'insecure' || kl === 'insecure_skip_verify') && isBoolTrue(scalarOf(v)) && !otelRecv) {
        findings.push(makeFinding('tls-security:otel-insecure-exporter', relPath, lineOf(v), `${label} disables TLS verification (${k}: true)`));
      }
      if (ENDPOINT_KEY_RE.test(k) && v.type === 'scalar' && !otelRecv) {
        const ep = parseEndpoint(v.value);
        if (ep && ep.scheme === 'http' && !isLoopbackHost(ep.host)) findings.push(makeFinding('tls-security:otel-insecure-exporter', relPath, lineOf(v), `${label} uses plaintext http:// endpoint "${ep.raw}"`));
        if (ep && !isAllowedHost(ep.host, allowHosts)) findings.push(makeFinding('security:telemetry-external-egress', relPath, lineOf(v), `${label} exports telemetry to non-local host "${ep.host}"`));
      }
      if (RETENTION_KEY_RE.test(k) && v.type === 'scalar') {
        const days = parseRetentionDays(k, v.value);
        if (days !== null && days >= 0 && days < MIN_RETENTION_DAYS) findings.push(makeFinding('security:audit-log-retention-short', relPath, lineOf(v), `${label} sets retention "${v.value}" (< ${MIN_RETENTION_DAYS}d)`));
      }
      if (!redacted && !redactCtx && CAPTURE_KEY_RE.test(k)) {
        const vals = v.type === 'seq' ? v.items : (v.type === 'scalar' ? [v] : entriesOf(v).map(([ck, cv]) => ({ type: 'scalar', line: lineOf(cv), value: ck })));
        for (const it of vals) if (typeof scalarOf(it) === 'string' && SENSITIVE_FIELD_RE.test(scalarOf(it))) findings.push(makeFinding('security:telemetry-pii-unredacted', relPath, lineOf(it, lineOf(v)), `${label} captures sensitive field "${scalarOf(it)}" without redaction`));
      }
      visit(v, nextPath, otelRecv, redactCtx);
    }
  }
  visit(doc, [], false, false);
  for (const rw of itemsOf(doc.map.remote_write)) if (rw.type === 'map' && !hasEndpointAuth(rw)) findings.push(makeFinding('security:observability-auth-disabled', relPath, lineOf(rw), 'Prometheus remote_write endpoint lacks authentication'));
  for (const recv of itemsOf(doc.map.receivers)) for (const wh of itemsOf(recv && recv.type === 'map' && recv.map.webhook_configs)) if (wh.type === 'map' && !hasEndpointAuth(wh)) findings.push(makeFinding('security:observability-auth-disabled', relPath, lineOf(wh), 'Alertmanager webhook_configs endpoint lacks authentication'));
  const pipes = doc.map.service && doc.map.service.type === 'map' ? entriesOf(doc.map.service.map.pipelines).length : 0;
  return Math.max(1, pipes || itemsOf(doc.map.remote_write).length || itemsOf(doc.map.receivers).length || entriesOf(doc.map.exporters).length);
}

function auditGrafanaIni(content, relPath, findings) {
  let section = '', anonLine = 0, anonEnabled = false, anonRole = '';
  const lines = String(content || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const clean = lines[i].replace(/^\s*[;#].*$/, '').trim();
    if (!clean) continue;
    const sec = /^\[([^\]]+)\]$/.exec(clean);
    if (sec) { section = sec[1].trim().toLowerCase(); continue; }
    const eq = clean.indexOf('=');
    if (eq <= 0) continue;
    const key = clean.slice(0, eq).trim().toLowerCase(), val = clean.slice(eq + 1).replace(/\s+[;#].*$/, '').trim().replace(/^["']|["']$/g, '');
    if (section === 'auth.anonymous') { if (key === 'enabled' && isBoolTrue(val)) { anonEnabled = true; anonLine = i + 1; } else if (key === 'org_role') anonRole = val; }
    else if (RETENTION_KEY_RE.test(key)) { const d = parseRetentionDays(key, val); if (d !== null && d >= 0 && d < MIN_RETENTION_DAYS) findings.push(makeFinding('security:audit-log-retention-short', relPath, i + 1, `[${section || 'default'}].${key} sets retention "${val}" (< ${MIN_RETENTION_DAYS}d)`)); }
  }
  if (anonEnabled) findings.push(makeFinding('security:observability-auth-disabled', relPath, anonLine || 1, `Grafana auth.anonymous is enabled${anonRole ? ` with org_role=${anonRole}` : ''}`));
  return 1;
}

function auditJournaldConf(content, relPath, findings) {
  let section = '';
  const lines = String(content || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const clean = lines[i].replace(/^\s*[;#].*$/, '').trim();
    if (!clean) continue;
    const sec = /^\[([^\]]+)\]$/.exec(clean);
    if (sec) { section = sec[1].trim().toLowerCase(); continue; }
    if (section && section !== 'journal') continue;
    const eq = clean.indexOf('=');
    if (eq <= 0) continue;
    const key = clean.slice(0, eq).trim().toLowerCase(), val = clean.slice(eq + 1).replace(/\s+[;#].*$/, '').trim();
    if (key === 'storage' && /^(?:volatile|none)$/i.test(val)) {
      findings.push(makeFinding('security:audit-log-retention-short', relPath, i + 1, `[Journal].Storage=${val} does not persist audit logs across reboots`));
    } else if (key === 'maxretentionsec') {
      const d = parseRetentionDays('retention', val);
      if (d !== null && d > 0 && d < MIN_RETENTION_DAYS) findings.push(makeFinding('security:audit-log-retention-short', relPath, i + 1, `[Journal].MaxRetentionSec="${val}" (< ${MIN_RETENTION_DAYS}d)`));
    }
  }
  return 1;
}

function auditAuditdRules(content, relPath, findings) {
  const lines = String(content || '').split(/\r?\n/);
  let watchCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const clean = lines[i].replace(/^\s*#.*$/, '').trim();
    if (!clean) continue;
    if (/^-e\s+0\b/.test(clean) || /^-a\s+never,task\b/i.test(clean)) {
      findings.push(makeFinding('security:audit-log-retention-short', relPath, i + 1, `auditd rule "${clean}" disables kernel audit logging`));
    } else if (/^-[wa]\s+/.test(clean)) watchCount += 1;
  }
  if (watchCount === 0) findings.push(makeFinding('security:audit-log-retention-short', relPath, 1, 'auditd rules file defines zero watch (-w) or syscall (-a) rules'));
  return 1;
}

function discoverObservabilityFiles(targetPath) {
  const abs = path.resolve(String(targetPath || ''));
  let lst;
  try { lst = fs.lstatSync(abs); } catch (err) {
    return { ok: false, rootReal: null, entries: [], notChecked: [{ path: targetPath, code: (err && err.code) || 'MISSING_TARGET', reason: 'Target path is missing or unreadable' }] };
  }
  if (lst.isSymbolicLink() || lst.isFile()) return { ok: true, rootReal: null, entries: [{ absPath: abs, relPath: path.basename(abs) }], notChecked: [] };
  if (!lst.isDirectory()) return { ok: false, rootReal: null, entries: [], notChecked: [{ path: targetPath, code: 'NOT_A_FILE', reason: 'Target is neither a file nor directory' }] };
  let rootReal;
  try { rootReal = fs.realpathSync(abs); } catch (err) { return { ok: false, rootReal: null, entries: [], notChecked: [{ path: targetPath, code: (err && err.code) || 'READ_ERROR', reason: 'Unreadable directory' }] }; }
  const entries = [], notChecked = [];
  (function walk(dir, ancestors) {
    let dirEntries;
    try { dirEntries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch (err) { notChecked.push({ path: ancestors.join('/') || '.', code: (err && err.code) || 'READ_ERROR', reason: 'Unreadable directory' }); return; }
    for (const e of dirEntries) {
      const full = path.join(dir, e.name), rel = [...ancestors, e.name].join('/');
      if (e.isDirectory()) { if (!isExcludedDirAt(ancestors, e.name) && !isAuditNonProdDir(ancestors, e.name)) walk(full, [...ancestors, e.name]); continue; }
      if ((e.isFile() || e.isSymbolicLink()) && isObservabilityConfig(rel)) entries.push({ absPath: full, relPath: rel });
    }
  })(rootReal, []);
  return { ok: true, rootReal, entries, notChecked };
}

function auditObservabilityPosture(opts = {}) {
  const targetPath = opts.target || opts.dir, allowHosts = Array.isArray(opts.allowHosts) ? opts.allowHosts : [];
  const files = [], findings = [], notChecked = [];
  let pipelinesAudited = 0;
  const disc = discoverObservabilityFiles(targetPath);
  notChecked.push(...disc.notChecked);
  for (const item of disc.entries) {
    const read = readTextSafe(item.absPath, { rootReal: disc.rootReal });
    if (!read.ok) { notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    const lower = item.relPath.toLowerCase();
    let count = 0;
    if (lower.endsWith('.ini')) count = auditGrafanaIni(read.content, item.relPath, findings);
    else if (isJournaldConfPath(item.relPath)) count = auditJournaldConf(read.content, item.relPath, findings);
    else if (isAuditdRulesPath(item.relPath)) count = auditAuditdRules(read.content, item.relPath, findings);
    else if (lower.endsWith('.json')) {
      try { count = auditNodeTree(jsonToNode(JSON.parse(read.content), 1), item.relPath, allowHosts, findings); }
      catch (err) { notChecked.push({ path: item.relPath, code: 'PARSE_ERROR', reason: `Invalid JSON: ${err.message}` }); continue; }
    } else { const docs = parseYamlDocuments(read.content); if (!docs.length) count = 1; else for (const d of docs) count += auditNodeTree(d, item.relPath, allowHosts, findings); }
    pipelinesAudited += count;
    files.push({ path: item.relPath, sha256: read.sha256, bytes: read.bytes });
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length, advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  let status = 'PASSED', reason = `Audited ${files.length} observability config(s) across ${pipelinesAudited} pipeline(s) with 0 findings`;
  if (!files.length || (notChecked.length > 0 && !blocking)) { status = 'NOT CHECKED'; reason = notChecked.length ? `Incomplete audit: ${notChecked.length} target(s) unreadable or rejected` : 'No observability or audit-log pipeline configs discovered'; }
  else if (blocking > 0) { status = 'BLOCKED'; reason = `Detected ${blocking} blocking zero-egress/audit-posture finding(s)`; }
  else if (advisory > 0) { status = 'ADVISORY'; reason = `Detected ${advisory} advisory audit-retention finding(s)`; }
  return { schemaVersion: '1.0.0', predicateType: OBSERVABILITY_PREDICATE_TYPE, generatedAt: opts.generatedAt || new Date().toISOString(), target: targetPath ? path.basename(path.resolve(String(targetPath))) : 'observability', status, reason, files, findings, notChecked, summary: { filesAudited: files.length, pipelinesAudited, blocking, advisory } };
}

const formatSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest Observability & Audit-Log Posture Auditor', informationUri: 'https://gatetest.io', rules: Object.values(RULES).map((r) => ({ id: r.id, name: r.name, shortDescription: { text: r.title }, help: { text: r.remediation }, defaultConfiguration: { level: r.severity === 'BLOCKED' ? 'error' : 'warning' } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.severity === 'BLOCKED' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: Math.max(1, f.line || 1) } } }] })),
  }],
});

function formatMarkdown(report) {
  const s = report.summary || { filesAudited: 0, pipelinesAudited: 0, blocking: 0, advisory: 0 };
  const lines = ['# GateTest Observability & Audit-Log Posture Report', '', `- **Status:** \`${report.status}\``, `- **Reason:** ${report.reason}`, `- **Audited:** ${s.filesAudited} file(s), ${s.pipelinesAudited} pipeline(s)`, `- **Findings:** ${s.blocking} blocking, ${s.advisory} advisory`, ''];
  if ((report.findings || []).length) lines.push('## Findings', '', '| Severity | Rule | Location | Message |', '| --- | --- | --- | --- |', ...report.findings.map((f) => `| ${f.severity} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message} |`), '');
  return lines.join('\n');
}

function signDsse(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const subject = (report.files || []).length ? report.files.map((f) => ({ name: f.path, digest: { sha256: f.sha256 } })) : [{ name: report.target || 'observability', digest: { sha256: sha256Hex(canonicalJson(report)) } }];
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject, predicateType: OBSERVABILITY_PREDICATE_TYPE, predicate: report }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsse(envelope, publicKeyPem) {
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
    try { return crypto.verify(null, pae, pubKey, sigBuf); } catch { return false; /* error-ok: signature rejected */ }
  });
  if (!matched) return fail('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== OBSERVABILITY_PREDICATE_TYPE || !statement.predicate || typeof statement.predicate.status !== 'string') return fail('Statement type, predicateType, or status mismatch');
  return { ok: true, status: 'verified', verdict: statement.predicate.status, keyId: matched.keyid || keyIdForPublicKey(pubKey), statement, report: statement.predicate };
}

module.exports = { OBSERVABILITY_PREDICATE_TYPE, RULES, readTextSafe, isObservabilityConfig, discoverObservabilityFiles, auditObservabilityPosture, formatMarkdown, formatSarif, signDsse, verifyDsse };
