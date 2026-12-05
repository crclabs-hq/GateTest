'use strict';

// Offline Reverse-Proxy & Edge Security-Header Posture Auditor (Nginx, Caddy, Apache).
// Deterministic SHA-256 digests, four-state honesty, SARIF 2.1.0, Markdown, Ed25519 DSSE v1.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const PKG_VERSION = require('../../package.json').version;
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { isExcludedDirAt, isAuditNonProdDir } = require('./walk-excludes');
const { stripPythonStringsAndComments } = require('./source-strip');

const EDGE_PROXY_PREDICATE_TYPE = 'https://gatetest.io/schemas/edge-proxy-posture/v1';
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const MAX_CONFIG_BYTES = 1024 * 1024;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DEPRECATED_TLS_RE = /^\+?(?:sslv?[23]|tlsv?1(?:\.0|\.1)?)$/i;
const NEG_TLS10_RE = /^-tlsv?1(?:\.0)?$/i;
const NEG_TLS11_RE = /^-tlsv?1\.1$/i;
const TLS_RE = { nginx: /^ssl_protocols\s+([^;]+)/i, apache: /^SSLProtocol\s+(.+)$/i, caddy: /^protocols\s+(.+)$/i };
const APACHE_HINT_RE = /(?:<VirtualHost\b|<Directory\b|^\s*(?:SSLProtocol|ServerTokens|Header|Options)\s+)/im;
const NGINX_HINT_RE = /^\s*(?:ssl_protocols|server_tokens|proxy_pass|add_header|autoindex|listen\s+\d|server_name\s+|location\s+\S+\s*\{|upstream\s+\S+\s*\{|server\s*\{)/im;

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
const unquote = (s) => String(s || '').trim().replace(/^["']|["']$/g, '').trim();

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function readFileNoFollow(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (st.size > MAX_CONFIG_BYTES) return { ok: false, reason: 'file-too-large' };
    const buf = fs.readFileSync(fd);
    return { ok: true, bytes: buf.length, sha256: sha256(buf), content: buf.toString('utf8') };
  } catch (err) {
    const code = err && err.code;
    return { ok: false, reason: code === 'ELOOP' ? 'symlink-refused' : (code === 'ENOENT' ? 'missing' : `read-error:${code || 'unknown'}`) };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeFileAtomic(filePath, content) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o644);
    fs.writeFileSync(fd, content, 'utf8');
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (ce) { /* error-ok: best-effort close */ void ce; } }
    try { fs.unlinkSync(tmpPath); } catch (ue) { /* error-ok: temp may not exist */ void ue; }
    throw err;
  }
}

function recognizeKindByName(baseName) {
  const lower = baseName.toLowerCase();
  if (lower === 'caddyfile' || lower.startsWith('caddyfile.') || lower.endsWith('.caddy')) return 'caddy';
  if (lower === '.htaccess' || lower === 'httpd.conf' || lower === 'apache2.conf') return 'apache';
  if (lower === 'nginx.conf' || /^nginx.*\.conf$/.test(lower) || lower.endsWith('.nginx')) return 'nginx';
  return lower.endsWith('.conf') ? 'conf' : null;
}

function resolveKind(baseName, content, requireHintForGenericConf = false) {
  const byName = recognizeKindByName(baseName);
  if (byName !== 'conf') return byName || 'nginx';
  const hasApache = APACHE_HINT_RE.test(content);
  const hasNginx = NGINX_HINT_RE.test(content);
  if (requireHintForGenericConf && !hasApache && !hasNginx) return null;
  return hasApache && !hasNginx ? 'apache' : 'nginx';
}

function stripComment(line) {
  const masked = stripPythonStringsAndComments(line);
  const trimmed = masked.trimEnd();
  if (trimmed.length === line.trimEnd().length) return line.trim();
  const hashIdx = line.indexOf('#', trimmed.length);
  return (hashIdx >= 0 ? line.slice(0, hashIdx) : line).trim();
}

function parseHeaderDirective(clean, kind, inCaddyHeader) {
  if (kind === 'nginx') {
    const m = /^add_header\s+([^\s;]+)\s+(.+?);?$/i.exec(clean);
    return m ? { name: unquote(m[1]).toLowerCase(), value: unquote(m[2].replace(/\s+always\s*$/i, '')) } : null;
  }
  if (kind === 'apache') {
    const m = /^Header\s+(?:(?:always|onsuccess)\s+)?(?:set|add|append|merge|setifempty)\s+([^\s]+)\s+(.+)$/i.exec(clean);
    return m ? { name: unquote(m[1]).toLowerCase(), value: unquote(m[2].replace(/\s+"?expr=.*$/i, '')) } : null;
  }
  const blockM = inCaddyHeader && !clean.startsWith('}') ? /^[+-]?([A-Za-z0-9-]+)\s+(.+)$/.exec(clean) : null;
  if (blockM) return { name: blockM[1].toLowerCase(), value: unquote(blockM[2]) };
  const m = /^header\s+(?:(?:@[^\s]+|\/[^\s]*)\s+)?[+-]?([A-Za-z0-9-]+)\s+(.+)$/i.exec(clean);
  return m && !m[2].startsWith('{') ? { name: m[1].toLowerCase(), value: unquote(m[2]) } : null;
}

function isDynamicUpstream(rawTarget) {
  const target = unquote(rawTarget);
  const idx = target.indexOf('://');
  const rest = idx === -1 ? target : target.slice(idx + 3);
  const authority = rest.includes('/') ? rest.slice(0, rest.indexOf('/')) : rest;
  return /\$(?:arg_|http_)/i.test(authority) || /^\$request_uri\b/i.test(authority);
}

const ORIGIN_FLAG_GUARD_RE = /^if\s*\(\s*\$(?:cors(?:_?(?:allow\w*|origin\w*|valid\w*|ok|enabled))?|allow\w*(?:origin|cors)\w*|origin\w*allow\w*)\b(?![^)]*=\s*["']?(?:0|false|no|off)["']?\s*\))/i;
const NGINX_ORIGIN_CMP_RE = /^if\s*\(\s*\$http_origin\s*(=|~\*?)\s*(.+)\)\s*(?:\{|$)/i;
const APACHE_ORIGIN_CMP_RE = /^<If\s+[^>]*%\{HTTP:Origin\}\s*(==|=~|in)\s*(.+?)\s*(?:&&|\|\||["']?\s*>)/i;
const LITERAL_HOST_RE = /(?:(?<![a-z0-9-])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z]{2,}\b|\blocalhost\b|(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d))/i;
const REGEX_HOST_RE = /(?:(?<![a-z0-9-])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\)?\\{1,2}\.(?:\(\?:?)?[a-z]{2,}\b|\blocalhost\b|(?<!\d)(?:\d{1,3}\\{1,2}\.){3}\d{1,3}(?!\d))/i;

function unwrapRegexLiteral(raw) {
  if (raw.length < 2) return raw;
  const mPref = raw[0] === 'm' && '/#|!'.includes(raw[1]);
  const delim = mPref ? raw[1] : ('/#|!'.includes(raw[0]) ? raw[0] : null);
  const start = mPref ? 2 : 1;
  if (!delim) return raw;
  const last = raw.lastIndexOf(delim);
  return last >= start && /^[a-z]*$/i.test(raw.slice(last + 1)) ? raw.slice(start, last).trim() : raw;
}

function splitTopLevelAlternation(pat) {
  const parts = [];
  let depth = 0, inClass = false, start = 0;
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i];
    if (ch === '\\') { i += 1; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') inClass = true;
    else if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (ch === '|' && depth === 0) { parts.push(pat.slice(start, i)); start = i + 1; }
  }
  parts.push(pat.slice(start));
  return parts;
}

function stripCharClasses(pat) {
  let out = '', inClass = false;
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i];
    if (ch === '\\' && i + 1 < pat.length) { if (!inClass) out += ch + pat[i + 1]; i += 1; continue; }
    if (inClass) { if (ch === ']') { inClass = false; out += ' '; } continue; }
    if (ch === '[') inClass = true;
    else out += ch;
  }
  return out;
}

function isOriginAllowlistGuard(clean) {
  if (ORIGIN_FLAG_GUARD_RE.test(clean)) return true;
  const m = NGINX_ORIGIN_CMP_RE.exec(clean) || APACHE_ORIGIN_CMP_RE.exec(clean);
  if (!m) return false;
  const op = m[1].toLowerCase();
  const raw = unquote(m[2]);
  if (!raw || raw.length > 4096) return false;
  if (op === '=' || op === '==' || op === 'in') return LITERAL_HOST_RE.test(raw);
  const pat = unwrapRegexLiteral(raw);
  if (!pat) return false;
  for (const rawBranch of splitTopLevelAlternation(pat)) {
    const branch = rawBranch.trim();
    if (!branch.startsWith('^') || !branch.endsWith('$') || branch.endsWith('\\$')) return false;
    const body = branch.slice(1, -1).replace(/\\\//g, '/').trim();
    if (!body || /(?<!\\)\.[*+]|\]\s*[*+?]\s*[a-z0-9]/i.test(body)) return false;
    const stripped = stripCharClasses(body).replace(/^(?:\(\?:?)?https?\??:\/\/\)?\??/i, '').trim();
    if (!stripped || !REGEX_HOST_RE.test(stripped)) return false;
  }
  return true;
}

function analyzeProxyConfig(relPath, kind, content) {
  const findings = [];
  const push = (ruleId, severity, cwe, line, message) => findings.push({ ruleId, severity, cwe, kind, file: relPath, line, message });
  const newScope = (guarded) => ({ wildcardLine: null, reflectedLine: null, credsLine: null, guarded });
  const scopes = [newScope(false)];
  const reportedCors = new Set();
  const flushScope = (sc) => {
    const originLine = sc.wildcardLine !== null ? sc.wildcardLine : (!sc.guarded ? sc.reflectedLine : null);
    if (originLine !== null && sc.credsLine !== null && !reportedCors.has(originLine)) {
      reportedCors.add(originLine);
      push('web-headers:wildcard-cors-with-credentials', 'BLOCKED', 'CWE-942', originLine, `Wildcard or reflected CORS origin paired with credentialed responses at ${relPath}:${originLine} and line ${sc.credsLine}`);
    }
  };
  let hasHsts = false, hasNosniff = false, caddyHeaderDepth = 0;
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const clean = stripComment(lines[i]);
    if (!clean) continue;
    if (kind === 'caddy') {
      if (/^header\b[^{]*\{\s*$/i.test(clean)) { caddyHeaderDepth += 1; continue; }
      if (caddyHeaderDepth > 0 && clean === '}') { caddyHeaderDepth -= 1; continue; }
    }
    if (kind === 'apache') {
      if (/^<\/(?:VirtualHost|Directory|DirectoryMatch|Location|LocationMatch|Files|FilesMatch|IfModule|If)\b/i.test(clean)) {
        if (scopes.length > 1) flushScope(scopes.pop());
        continue;
      }
      if (/^<(?:VirtualHost|Directory|DirectoryMatch|Location|LocationMatch|Files|FilesMatch|IfModule|If)\b/i.test(clean)) {
        scopes.push(newScope(scopes[scopes.length - 1].guarded || isOriginAllowlistGuard(clean)));
        continue;
      }
    } else {
      const opens = (clean.match(/\{/g) || []).length;
      const closes = (clean.match(/\}/g) || []).length;
      if (opens > closes && !/^add_header\b/i.test(clean)) {
        const guarded = scopes[scopes.length - 1].guarded || isOriginAllowlistGuard(clean);
        for (let k = 0; k < opens - closes; k += 1) scopes.push(newScope(guarded));
      } else if (closes > opens && !/^add_header\b/i.test(clean)) {
        for (let k = 0; k < closes - opens && scopes.length > 1; k += 1) flushScope(scopes.pop());
      }
    }
    const tlsM = TLS_RE[kind].exec(clean);
    if (tlsM) {
      const tokens = tlsM[1].trim().split(/\s+/).map(unquote).filter(Boolean);
      const bad = tokens.filter((t) => DEPRECATED_TLS_RE.test(t));
      const allNoNeg = kind === 'apache' && tokens.some((t) => /^\+?all$/i.test(t)) && (!tokens.some((t) => NEG_TLS10_RE.test(t)) || !tokens.some((t) => NEG_TLS11_RE.test(t)));
      if (bad.length > 0 || allNoNeg) push('tls-security:deprecated-tls-protocol', 'BLOCKED', 'CWE-327', lineNo, `Deprecated TLS/SSL protocol enabled (${bad.length ? bad.join(', ') : 'all without -TLSv1/-TLSv1.1'}) in ${relPath}:${lineNo}`);
    }
    const hdr = parseHeaderDirective(clean, kind, caddyHeaderDepth > 0);
    if (hdr) {
      const sc = scopes[scopes.length - 1];
      if (hdr.name === 'access-control-allow-origin') {
        if (hdr.value === '*' && sc.wildcardLine === null) sc.wildcardLine = lineNo;
        else if (/\$http_origin\b|\{http\.request\.header\.origin\}|%\{(?:http[:_]origin|req:origin)\}/i.test(hdr.value) && sc.reflectedLine === null) sc.reflectedLine = lineNo;
      }
      if (hdr.name === 'access-control-allow-credentials' && hdr.value.toLowerCase() === 'true' && sc.credsLine === null) sc.credsLine = lineNo;
      if (hdr.name === 'strict-transport-security' && hdr.value.length > 0) hasHsts = true;
      if (hdr.name === 'x-content-type-options' && /\bnosniff\b/i.test(hdr.value)) hasNosniff = true;
    }
    if (kind === 'nginx') {
      if (/^autoindex\s+on\b/i.test(clean)) push('web-headers:directory-listing-enabled', 'BLOCKED', 'CWE-548', lineNo, `Nginx directory listing enabled via autoindex on at ${relPath}:${lineNo}`);
      const ppM = /^proxy_pass\s+([^\s;]+)/i.exec(clean);
      if (ppM && isDynamicUpstream(ppM[1])) push('web-headers:dynamic-upstream-ssrf', 'BLOCKED', 'CWE-918', lineNo, `Nginx proxy_pass interpolates untrusted request variable into upstream host at ${relPath}:${lineNo}`);
      if (/^server_tokens\s+on\b/i.test(clean)) push('web-headers:missing-baseline-security-headers', 'ADVISORY', 'CWE-200', lineNo, `Nginx exposes version banner via server_tokens on at ${relPath}:${lineNo}`);
    } else if (kind === 'apache') {
      const optM = /^Options\s+(.+)$/i.exec(clean);
      if (optM && optM[1].split(/\s+/).some((t) => /^\+?Indexes$/i.test(t))) push('web-headers:directory-listing-enabled', 'BLOCKED', 'CWE-548', lineNo, `Apache directory listing enabled via Options Indexes at ${relPath}:${lineNo}`);
      if (/^ServerTokens\s+Full\b/i.test(clean)) push('web-headers:missing-baseline-security-headers', 'ADVISORY', 'CWE-200', lineNo, `Apache exposes version banner via ServerTokens Full at ${relPath}:${lineNo}`);
    } else if (/^file_server\b.*\bbrowse\b/i.test(clean)) {
      push('web-headers:directory-listing-enabled', 'BLOCKED', 'CWE-548', lineNo, `Caddy directory browsing enabled via file_server browse at ${relPath}:${lineNo}`);
    }
  }
  while (scopes.length > 0) flushScope(scopes.pop());
  if (!hasHsts) push('web-headers:missing-baseline-security-headers', 'ADVISORY', 'CWE-693', 1, `Missing Strict-Transport-Security header in ${relPath}`);
  if (!hasNosniff) push('web-headers:missing-baseline-security-headers', 'ADVISORY', 'CWE-693', 1, `Missing X-Content-Type-Options nosniff header in ${relPath}`);
  return findings;
}

function walkProxyDir(rootDir, auditedFiles, findings, notChecked) {
  const resolved = path.resolve(rootDir);
  let rootSt;
  try { rootSt = fs.lstatSync(resolved); } catch (err) { notChecked.push({ path: resolved, reason: err && err.code === 'ENOENT' ? 'missing' : 'unreadable' }); return; }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) { notChecked.push({ path: resolved, reason: rootSt.isSymbolicLink() ? 'symlink-refused' : 'not-a-directory' }); return; }
  const realRoot = fs.realpathSync(resolved);
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const visit = (dir, ancestors) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { notChecked.push({ path: toPosix(path.relative(realRoot, dir) || '.'), reason: `read-error:${err && err.code ? err.code : 'unknown'}` }); return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = toPosix(path.relative(realRoot, full));
      if (ent.isSymbolicLink()) { if (recognizeKindByName(ent.name)) notChecked.push({ path: rel, reason: 'symlink-refused' }); continue; }
      if (ent.isDirectory()) { if (!isExcludedDirAt(ancestors, ent.name) && !isAuditNonProdDir(ancestors, ent.name)) visit(full, [...ancestors, ent.name]); continue; }
      if (!ent.isFile() || !recognizeKindByName(ent.name)) continue;
      const read = readFileNoFollow(full);
      if (!read.ok) { notChecked.push({ path: rel, reason: read.reason }); continue; }
      const realFile = fs.realpathSync(full);
      if (!realFile.startsWith(rootPrefix) || realFile !== full) { notChecked.push({ path: rel, reason: 'symlink-refused' }); continue; }
      const kind = resolveKind(ent.name, read.content, true);
      if (!kind) continue;
      auditedFiles.push({ path: rel, kind, bytes: read.bytes, sha256: read.sha256 });
      findings.push(...analyzeProxyConfig(rel, kind, read.content));
    }
  };
  visit(realRoot, []);
}

function auditEdgeProxy(input, opts = {}) {
  const dirs = [];
  const files = [];
  if (typeof input === 'string') {
    let st = null;
    try { st = fs.lstatSync(path.resolve(input)); } catch (err) { /* error-ok: missing handled below */ void err; }
    if (st && st.isDirectory() && !st.isSymbolicLink()) dirs.push(input); else files.push(input);
  } else if (input && typeof input === 'object') {
    if (input.dir) dirs.push(input.dir);
    if (Array.isArray(input.dirs)) dirs.push(...input.dirs);
    if (input.file) files.push(input.file);
    if (Array.isArray(input.files)) files.push(...input.files);
  }
  const auditedFiles = [], findings = [], notChecked = [];
  const auditedAt = opts.issuedAt || (input && input.issuedAt) || new Date().toISOString();
  for (const d of dirs) walkProxyDir(d, auditedFiles, findings, notChecked);
  for (const f of files) {
    const resolved = path.resolve(String(f));
    const display = path.basename(resolved) || String(f);
    const read = readFileNoFollow(resolved);
    if (!read.ok) { notChecked.push({ path: display, reason: read.reason }); continue; }
    const kind = resolveKind(display, read.content);
    auditedFiles.push({ path: display, kind, bytes: read.bytes, sha256: read.sha256 });
    findings.push(...analyzeProxyConfig(display, kind, read.content));
  }
  auditedFiles.sort((a, b) => a.path.localeCompare(b.path));
  notChecked.sort((a, b) => a.path.localeCompare(b.path));
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const verdict = blocking > 0 ? 'BLOCKED' : (auditedFiles.length === 0 || notChecked.length > 0 ? 'NOT CHECKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const exitCode = verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0);
  const configDigestSha256 = sha256(canonicalJson({ files: auditedFiles.map((f) => ({ path: f.path, kind: f.kind, sha256: f.sha256 })), notChecked }));
  return { schemaVersion: '1.0.0', predicateType: EDGE_PROXY_PREDICATE_TYPE, verdict, exitCode, auditedAt, configDigestSha256, counts: { filesAudited: auditedFiles.length, blocking, advisory, notChecked: notChecked.length }, auditedFiles, findings, notChecked };
}

function toSarif(report) {
  const rep = report && typeof report === 'object' ? report : {};
  const rulesMap = new Map();
  const results = (Array.isArray(rep.findings) ? rep.findings : []).map((f) => {
    const level = f.severity === 'BLOCKED' ? 'error' : 'warning';
    if (!rulesMap.has(f.ruleId)) rulesMap.set(f.ruleId, { id: f.ruleId, shortDescription: { text: `Edge proxy security rule ${f.ruleId}` }, defaultConfiguration: { level }, properties: { cwe: f.cwe } });
    return { ruleId: f.ruleId, level, message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: toPosix(f.file) }, region: { startLine: Math.max(1, Number(f.line) || 1) } } }], properties: { kind: f.kind, cwe: f.cwe } };
  });
  return { $schema: SARIF_SCHEMA, version: '2.1.0', runs: [{ tool: { driver: { name: 'GateTest Edge Proxy Auditor', version: PKG_VERSION, informationUri: 'https://gatetest.io', rules: [...rulesMap.values()].sort((a, b) => a.id.localeCompare(b.id)) } }, results, properties: { verdict: rep.verdict || 'NOT CHECKED', configDigestSha256: rep.configDigestSha256 || null, notCheckedCount: (rep.notChecked || []).length } }] };
}

function renderMarkdown(report) {
  const rep = report || {};
  const c = rep.counts || { filesAudited: 0, blocking: 0, advisory: 0, notChecked: 0 };
  const lines = [`# Edge Proxy Posture Audit: ${rep.verdict || 'NOT CHECKED'}`, `- Files audited: ${c.filesAudited} | Blocking: ${c.blocking} | Advisory: ${c.advisory} | Not checked: ${c.notChecked}`, `- Config digest SHA-256: \`${rep.configDigestSha256 || ''}\``];
  if (Array.isArray(rep.findings) && rep.findings.length > 0) lines.push('', '## Findings', ...rep.findings.map((f) => `- **[${f.severity}]** \`${f.ruleId}\` (${f.cwe}) — ${f.file}:${f.line}: ${f.message}`));
  if (Array.isArray(rep.notChecked) && rep.notChecked.length > 0) lines.push('', '## Not Checked', ...rep.notChecked.map((n) => `- \`${n.path}\` (${n.reason})`));
  return lines.join('\n');
}

function signEdgeProxyReport(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const resolvedKeyId = keyId || keyIdForPublicKey(crypto.createPublicKey(privKey));
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'edge-proxy-posture', digest: { sha256: report.configDigestSha256 || sha256(canonicalJson(report)) } }], predicateType: EDGE_PROXY_PREDICATE_TYPE, predicate: report };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: resolvedKeyId, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyEdgeProxyEnvelope(envelope, publicKeyPem) {
  const fail = (reason) => ({ verified: false, ok: false, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || !publicKeyPem) return fail('DSSE envelope and Ed25519 public key PEM are required');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('Invalid DSSE payload or missing signatures');
  let pubKey, derivedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Unsupported key type "${pubKey.asymmetricKeyType}"`);
    derivedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.find((e) => { const b = e && decodeStrictBase64(e.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); });
  if (!matched) return fail('Ed25519 DSSE signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== EDGE_PROXY_PREDICATE_TYPE) return fail('Unexpected in-toto statement type or predicateType');
  const pred = statement.predicate;
  if (!pred || !VALID_VERDICTS.has(pred.verdict)) return fail('Invalid predicate verdict');
  if (pred.verdict === 'PASSED' && (!Array.isArray(pred.auditedFiles) || pred.auditedFiles.length === 0 || (pred.findings && pred.findings.length > 0) || (pred.notChecked && pred.notChecked.length > 0))) return fail('Honesty violation in PASSED attestation');
  return { verified: true, ok: true, keyId: matched.keyid || derivedKeyId, verdict: pred.verdict, predicateType: statement.predicateType, configDigestSha256: pred.configDigestSha256 || null, statement, report: pred, reason: `Verified Ed25519 DSSE edge proxy posture attestation (verdict=${pred.verdict})` };
}

module.exports = { EDGE_PROXY_PREDICATE_TYPE, auditEdgeProxy, toSarif, renderMarkdown, signEdgeProxyReport, verifyEdgeProxyEnvelope, readFileNoFollow, writeFileAtomic };
