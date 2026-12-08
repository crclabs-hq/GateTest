'use strict';

/**
 * Offline Zero-Egress Database Schema, ORM (Prisma/JSON) & Multi-Tenant PII Governance Auditor.
 * Deterministic SHA-256 digests, O_NOFOLLOW atomic I/O, four-state honesty, SARIF 2.1.0, Markdown, Ed25519 DSSE v1.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const PKG_VERSION = require('../../package.json').version;
const { isExcludedDirAt, isAuditNonProdDir } = require('./walk-excludes');

const DB_GOVERNANCE_PREDICATE_TYPE = 'https://gatetest.io/schemas/db-governance-audit/v1';
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const MAX_SCHEMA_BYTES = 4 * 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);

const SENSITIVE_COL_RE = /^(?:(?:user|account|client|db|auth|admin|service|customer|billing|payment|credit|debit)[_-]?)?(?:password|passwd|secret|api[_-]?key|api[_-]?secret|ssn|social[_-]?security(?:[_-]?number)?|tax[_-]?id|card[_-]?number|pan|cvv|private[_-]?key)$/i;
const SAFE_PROTECTED_RE = /(?:^|_|-)(?:enc|encrypted|cipher|ciphertext|hash|hashed|digest|sealed|masked|last4|salt)(?:$|_|-)|(?:Enc|Encrypted|Cipher|Ciphertext|Hash|Hashed|Digest|Sealed|Masked|Last4|Salt)$|^(?:enc|encrypted|hashed|sealed|masked)[A-Z_]/;
const AUDIT_MODEL_RE = /^(?:audit(?:log|event|trail)|compliance(?:event|log)|accesslog|evidencerecord|security(?:event|log))s?$/i;
const TENANT_MODEL_RE = /^(?:tenant|organization|org|workspace)s?$/i;
const GLOBAL_EXEMPT_MODEL_RE = /^(?:tenant|organization|org|workspace|user|account|session|verificationtoken|refreshtoken|migration|schemamigration|prismamigrations|lookup|country|currency|role|permission|plan|featureflag)s?$/i;
const MIGRATION_MODEL_RE = /^(?:migration|schemamigration|prismamigrations)s?$/i;
const TENANT_COL_NAMES = new Set(['tenantid', 'orgid', 'organizationid', 'workspaceid']);
const CREDENTIAL_URL_RE = /^(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|mssql|sqlserver|cockroachdb):\/\/[^/\s"'@]+:[^/\s"'@]+@[^\s"']+/i;
const ENV_EXPR_RE = /^(?:env\s*\(\s*["'][^"']+["']\s*\)|\$\{[A-Za-z_][A-Za-z0-9_]*\})$/;
const RDONLY_NF = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const WR_EXCL_NF = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);

const sha256Hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const normId = (v) => String(v || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
const isPgHbaPath = (rel) => path.posix.basename(toPosix(rel)).toLowerCase() === 'pg_hba.conf';
const isPostgresConfPath = (rel) => {
  const norm = toPosix(rel), base = path.posix.basename(norm).toLowerCase(), parent = path.posix.basename(path.posix.dirname(norm)).toLowerCase();
  return base === 'postgresql.conf' || (base.endsWith('.conf') && base !== 'pg_hba.conf' && (parent === 'postgres' || parent === 'postgresql'));
};
const isSchemaFilename = (rel) => {
  const base = path.posix.basename(toPosix(rel));
  return base.endsWith('.prisma') || base === 'db-schema.json' || base.endsWith('.schema.json') || isPgHbaPath(rel) || isPostgresConfPath(rel);
};
const closeQuiet = (fd) => { if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; /* error-ok: best-effort close */ } } };
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64'); return buf.toString('base64') === b64 ? buf : null;
};
const safeEqualText = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

/** Atomically read a regular file with O_RDONLY | O_NOFOLLOW + fstatSync (zero TOCTOU). */
function readRegularFileNoFollow(filePath, maxBytes = MAX_SCHEMA_BYTES, rootPrefix = null) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'EINVAL', reason: 'invalid-path' };
  const resolved = path.resolve(filePath); let fd = null;
  try {
    fd = fs.openSync(resolved, RDONLY_NF);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOTFILE', reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, code: 'EFBIG', reason: 'file-too-large' };
    if (rootPrefix !== null && rootPrefix !== undefined) {
      if (typeof rootPrefix !== 'string' || !rootPrefix.trim() || rootPrefix.includes('\0')) return { ok: false, code: 'EACCES', reason: 'path-escape-refused' };
      const resolvedRoot = path.resolve(rootPrefix);
      let realRoot;
      try { realRoot = fs.realpathSync(resolvedRoot); } catch { return { ok: false, code: 'EACCES', reason: 'path-escape-refused' }; }
      const sepRoot = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
      const real = fs.realpathSync(resolved);
      if (!real.startsWith(sepRoot)) return { ok: false, code: 'EACCES', reason: 'path-escape-refused' };
      const rel = path.relative(resolvedRoot, resolved);
      const expected = (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) ? path.join(realRoot, rel) : resolved;
      if (real !== expected) return { ok: false, code: 'ELOOP', reason: 'symlink-refused' };
    }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) { const code = (err && err.code) || 'EIO'; return { ok: false, code, reason: code === 'ELOOP' ? 'symlink-refused' : `read-error:${code}` }; }
  finally { closeQuiet(fd); }
}

/** Atomically write a file via O_CREAT | O_EXCL | O_NOFOLLOW temp file + fsync + rename. */
function atomicWriteNoFollow(targetPath, content) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) return { ok: false, reason: 'Invalid output path' };
  const resolved = path.resolve(targetPath); const parentDir = path.dirname(resolved);
  let dirFd = null; let probeFd = null; let fd = null;
  try { fs.mkdirSync(parentDir, { recursive: true, mode: 0o755 }); dirFd = fs.openSync(parentDir, RDONLY_NF); if (!fs.fstatSync(dirFd).isDirectory()) return { ok: false, reason: `Parent path is not a directory: ${parentDir}` }; }
  catch (err) { return { ok: false, reason: err && err.code === 'ELOOP' ? `Refused symlinked parent dir: ${parentDir}` : `Cannot access parent dir: ${err.message}` }; }
  finally { closeQuiet(dirFd); }
  try { probeFd = fs.openSync(resolved, RDONLY_NF); if (!fs.fstatSync(probeFd).isFile()) return { ok: false, reason: `Refused non-regular output file: ${resolved}` }; }
  catch (err) { if (err && err.code === 'ELOOP') return { ok: false, reason: `Refused symlinked output file: ${resolved}` }; if (!err || err.code !== 'ENOENT') return { ok: false, reason: `Cannot inspect output file: ${err.message}` }; }
  finally { closeQuiet(probeFd); }
  const tmpPath = `${resolved}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fd = fs.openSync(tmpPath, WR_EXCL_NF, 0o644);
    fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmpPath, resolved);
    return { ok: true, path: resolved };
  } catch (err) { closeQuiet(fd); try { fs.unlinkSync(tmpPath); } catch (e) { void e; /* error-ok: best-effort temp cleanup */ } return { ok: false, reason: `Atomic write failed: ${err.message}` }; }
}

function parsePrismaSchema(content) {
  const lines = content.split(/\r?\n/); const models = []; const datasources = [];
  let block = null; let mark = { encrypted: false, hashed: false };
  const resetMark = () => { mark = { encrypted: false, hashed: false }; };
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]; const lineNo = i + 1; const trimmed = raw.trim();
    if (!trimmed) { resetMark(); continue; }
    if (trimmed.startsWith('//')) { if (/@encrypted\b/i.test(trimmed)) mark.encrypted = true; if (/@hashed\b/i.test(trimmed)) mark.hashed = true; continue; }
    if (!block) {
      const mModel = /^model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/.exec(trimmed);
      const mDs = !mModel && /^datasource\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/.exec(trimmed);
      if (mModel) block = { kind: 'model', name: mModel[1], line: lineNo, fields: [] };
      else if (mDs) block = { kind: 'datasource', name: mDs[1], line: lineNo, url: null, urlLine: lineNo };
      resetMark(); continue;
    }
    if (trimmed.startsWith('}')) {
      (block.kind === 'model' ? models : datasources).push(block.kind === 'model' ? { name: block.name, line: block.line, fields: block.fields } : { name: block.name, line: block.line, url: block.url, urlLine: block.urlLine });
      block = null; resetMark(); continue;
    }
    if (block.kind === 'datasource') {
      const mUrl = /^url\s*=\s*(?:"([^"]*)"|'([^']*)'|(env\s*\([^)]*\)))/.exec(trimmed);
      if (mUrl) { block.url = mUrl[1] ?? mUrl[2] ?? mUrl[3]; block.urlLine = lineNo; }
      continue;
    }
    if (trimmed.startsWith('@@')) { resetMark(); continue; }
    const cIdx = raw.indexOf('//'); const codePart = (cIdx === -1 ? raw : raw.slice(0, cIdx)).trim(); const commentPart = cIdx === -1 ? '' : raw.slice(cIdx);
    const mField = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_[\]?]*)(.*)$/.exec(codePart);
    if (mField) {
      const relDel = /\bonDelete\s*:\s*([A-Za-z]+)/i.exec(mField[3] || '');
      block.fields.push({ name: mField[1], type: mField[2], line: lineNo, encrypted: mark.encrypted || /@encrypted\b/i.test(commentPart), hashed: mark.hashed || /@hashed\b/i.test(commentPart), onDelete: relDel ? relDel[1] : null });
    }
    resetMark();
  }
  return { format: 'prisma', multiTenant: false, models, datasources };
}

function parseJsonSchema(content) {
  let doc;
  try { doc = JSON.parse(content); } catch (err) { return { error: `invalid-json:${err.message}` }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { error: 'schema-json-not-object' };
  const rawModels = Array.isArray(doc.models) ? doc.models : (Array.isArray(doc.tables) ? doc.tables : null);
  if (!rawModels) {
    if (typeof doc.$schema === 'string' && /json-schema\.org/i.test(doc.$schema)) return { skip: true };
    return { error: 'schema-json-missing-models' };
  }
  const models = rawModels.filter((m) => m && typeof m === 'object' && typeof m.name === 'string' && m.name.trim()).map((m) => ({
    name: m.name.trim(), line: Number.isInteger(m.line) && m.line > 0 ? m.line : 1,
    fields: (Array.isArray(m.fields) ? m.fields : (Array.isArray(m.columns) ? m.columns : [])).filter((f) => f && typeof f === 'object' && typeof f.name === 'string' && f.name.trim()).map((f) => ({
      name: f.name.trim(), type: typeof f.type === 'string' ? f.type : 'unknown', line: Number.isInteger(f.line) && f.line > 0 ? f.line : 1,
      encrypted: f.encrypted === true, hashed: f.hashed === true,
      onDelete: typeof f.onDelete === 'string' ? f.onDelete : (f.references && typeof f.references.onDelete === 'string' ? f.references.onDelete : null),
    })),
  }));
  const datasources = [doc.datasource, ...(Array.isArray(doc.datasources) ? doc.datasources : [])]
    .filter((ds) => ds && typeof ds === 'object' && typeof ds.url === 'string')
    .map((ds) => ({ name: ds.name || 'default', line: 1, url: ds.url, urlLine: 1 }));
  return { format: 'json', multiTenant: doc.multiTenant === true, models, datasources };
}

function evaluateParsedSchema(relPath, parsed, findings) {
  const isMultiTenant = parsed.multiTenant === true || parsed.models.some((m) => TENANT_MODEL_RE.test(normId(m.name)));
  for (const ds of parsed.datasources) {
    const url = typeof ds.url === 'string' ? ds.url.trim() : '';
    if (url && !ENV_EXPR_RE.test(url) && CREDENTIAL_URL_RE.test(url)) findings.push({ ruleId: 'sql-migrations:plaintext-datasource-url', severity: 'BLOCKED', cwe: 'CWE-798', file: relPath, line: ds.urlLine || ds.line || 1, model: `datasource:${ds.name}`, field: 'url', message: `Datasource "${ds.name}" embeds plaintext database credentials in url; use env("DATABASE_URL") instead.` });
  }
  for (const model of parsed.models) {
    const mNorm = normId(model.name); const isAudit = AUDIT_MODEL_RE.test(mNorm);
    const hasTenant = model.fields.some((f) => TENANT_COL_NAMES.has(normId(f.name)));
    const hasCreatedAt = model.fields.some((f) => normId(f.name) === 'createdat');
    for (const f of model.fields) {
      if (!f.encrypted && !f.hashed && !SAFE_PROTECTED_RE.test(f.name) && SENSITIVE_COL_RE.test(f.name)) findings.push({ ruleId: 'data-integrity:plaintext-credential-or-pii-column', severity: 'BLOCKED', cwe: 'CWE-312', file: relPath, line: f.line || model.line || 1, model: model.name, field: f.name, message: `Model "${model.name}" defines sensitive column "${f.name}" without hash/encryption marker.` });
      if (isAudit && typeof f.onDelete === 'string' && /^cascade$/i.test(f.onDelete.trim())) findings.push({ ruleId: 'data-integrity:audit-log-cascade-delete', severity: 'BLOCKED', cwe: 'CWE-778', file: relPath, line: f.line || model.line || 1, model: model.name, field: f.name, message: `Audit model "${model.name}" field "${f.name}" sets onDelete: Cascade, permitting destructive erasure of immutable audit history.` });
    }
    if (isMultiTenant && !GLOBAL_EXEMPT_MODEL_RE.test(mNorm) && !hasTenant) findings.push({ ruleId: 'sql-migrations:missing-tenant-scoping-column', severity: 'BLOCKED', cwe: 'CWE-284', file: relPath, line: model.line || 1, model: model.name, field: null, message: `Multi-tenant model "${model.name}" lacks a tenant scoping column (tenantId / orgId / organizationId / workspaceId).` });
    if (!MIGRATION_MODEL_RE.test(mNorm) && !hasCreatedAt) findings.push({ ruleId: 'data-integrity:missing-audit-timestamps', severity: 'ADVISORY', cwe: 'CWE-778', file: relPath, line: model.line || 1, model: model.name, field: null, message: `Model "${model.name}" lacks a createdAt / created_at audit timestamp column.` });
  }
}

function auditPgHbaContent(relPath, content, findings) {
  const lines = String(content || '').split(/\r?\n/);
  let rules = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const clean = lines[i].replace(/#.*$/, '').trim();
    if (!clean) continue;
    const toks = clean.split(/\s+/);
    if (toks.length < 4) continue;
    rules += 1;
    const type = toks[0].toLowerCase(), isLocal = type === 'local';
    const addr = isLocal ? 'local' : (toks.length >= 5 ? toks[3].toLowerCase() : '');
    const method = (isLocal ? toks[3] : (toks.length >= 6 && !addr.includes('/') ? toks[5] : toks[4] || '')).toLowerCase();
    const isLoopback = isLocal || addr === '127.0.0.1/32' || addr === '::1/128' || addr === 'localhost' || addr === '127.0.0.1';
    if (method === 'trust' && !isLocal) findings.push({ ruleId: 'sql-migrations:plaintext-datasource-url', severity: 'BLOCKED', cwe: 'CWE-287', file: relPath, line: i + 1, model: 'pg_hba', field: addr, message: `pg_hba.conf allows unauthenticated trust authentication for ${type} (${addr}).` });
    else if (method === 'password') findings.push({ ruleId: 'sql-migrations:plaintext-datasource-url', severity: 'BLOCKED', cwe: 'CWE-319', file: relPath, line: i + 1, model: 'pg_hba', field: addr, message: `pg_hba.conf permits plaintext password authentication (${addr}); use scram-sha-256 or peer.` });
    else if (method === 'md5') findings.push({ ruleId: 'data-integrity:missing-audit-timestamps', severity: 'ADVISORY', cwe: 'CWE-327', file: relPath, line: i + 1, model: 'pg_hba', field: addr, message: `pg_hba.conf uses legacy md5 authentication (${addr}); upgrade to scram-sha-256.` });
    if (type === 'hostnossl' && !isLoopback) findings.push({ ruleId: 'sql-migrations:plaintext-datasource-url', severity: 'BLOCKED', cwe: 'CWE-319', file: relPath, line: i + 1, model: 'pg_hba', field: addr, message: `pg_hba.conf permits non-TLS hostnossl connections from non-loopback address "${addr}".` });
  }
  return { format: 'pg-hba', rules };
}

function auditPostgresConfContent(relPath, content, findings) {
  const lines = String(content || '').split(/\r?\n/);
  let listen = 'localhost', ssl = null, sslLine = 1, settings = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const clean = lines[i].replace(/#.*$/, '').trim();
    if (!clean) continue;
    const m = /^([a-zA-Z_][a-zA-Z0-9_.]*)\s*(?:=|\s)\s*(.+)$/.exec(clean);
    if (!m) continue;
    settings += 1;
    const key = m[1].toLowerCase(), val = m[2].trim().replace(/^['"]|['"]$/g, '').trim().toLowerCase();
    if (key === 'listen_addresses') listen = val;
    else if (key === 'ssl') { ssl = val; sslLine = i + 1; }
    else if (key === 'password_encryption' && val === 'md5') findings.push({ ruleId: 'data-integrity:missing-audit-timestamps', severity: 'ADVISORY', cwe: 'CWE-327', file: relPath, line: i + 1, model: 'postgres-conf', field: key, message: 'PostgreSQL password_encryption is set to legacy md5; use scram-sha-256.' });
    else if (key === 'log_connections' && (val === 'off' || val === 'false')) findings.push({ ruleId: 'data-integrity:missing-audit-timestamps', severity: 'ADVISORY', cwe: 'CWE-778', file: relPath, line: i + 1, model: 'postgres-conf', field: key, message: 'PostgreSQL log_connections is disabled; enable connection audit logging.' });
  }
  const nonLocalListen = listen.split(',').map((s) => s.trim()).some((h) => h === '*' || h === '0.0.0.0' || h === '::');
  if (nonLocalListen && (ssl === 'off' || ssl === 'false')) findings.push({ ruleId: 'sql-migrations:plaintext-datasource-url', severity: 'BLOCKED', cwe: 'CWE-319', file: relPath, line: sslLine, model: 'postgres-conf', field: 'ssl', message: `PostgreSQL listens publicly (${listen}) with ssl = off.` });
  return { format: 'postgres-conf', settings };
}

function discoverSchemaFiles(rootDir) {
  const files = []; const notChecked = []; const resolved = path.resolve(rootDir); let fd = null;
  try { fd = fs.openSync(resolved, RDONLY_NF); if (!fs.fstatSync(fd).isDirectory()) return { ok: false, files, notChecked: [{ path: resolved, reason: 'not-a-directory' }] }; }
  catch (err) { return { ok: false, files, notChecked: [{ path: resolved, reason: err && err.code === 'ELOOP' ? 'symlink-refused' : `dir-error:${(err && err.code) || 'EIO'}` }] }; }
  finally { closeQuiet(fd); }
  const realRoot = fs.realpathSync(resolved); const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const walk = (curDir, ancestors, depth) => {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch (err) { notChecked.push({ path: toPosix(path.relative(realRoot, curDir) || '.'), reason: `readdir-error:${(err && err.code) || 'EIO'}` }); return; }
    entries.sort((a, b) => cmpStr(a.name, b.name));
    for (const entry of entries) {
      const full = path.join(curDir, entry.name); const rel = toPosix(path.relative(realRoot, full));
      if (entry.isSymbolicLink()) { if (isSchemaFilename(rel)) notChecked.push({ path: rel, reason: 'symlink-refused' }); continue; }
      if (entry.isDirectory()) { if (!isExcludedDirAt(ancestors, entry.name) && !isAuditNonProdDir(ancestors, entry.name)) walk(full, [...ancestors, entry.name], depth + 1); }
      else if (entry.isFile() && isSchemaFilename(rel)) files.push({ full, rel });
    }
  };
  walk(realRoot, [], 0);
  return { ok: true, realRoot, rootPrefix, files, notChecked };
}

function renderMarkdown(report) {
  const lines = [`# Database Governance Audit: ${report.verdict}`, `- Files audited: ${report.inspectedFiles.length} | Models audited: ${report.modelsAudited} | Blocking: ${report.counts.blocking} | Advisory: ${report.counts.advisory} | Not checked: ${report.notChecked.length}`, `- Schema SHA-256: \`${report.schemaDigestSha256}\``];
  if (report.findings.length > 0) lines.push('', '## Findings', ...report.findings.map((f) => `- **[${f.severity}]** \`${f.ruleId}\` (${f.cwe}) — \`${f.file}:${f.line}\`: ${f.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', ...report.notChecked.map((nc) => `- \`${nc.path}\` (${nc.reason})`));
  return `${lines.join('\n')}\n`;
}

function toSarif(report) {
  const rulesById = new Map();
  const results = (report.findings || []).map((f) => {
    const level = f.severity === 'BLOCKED' ? 'error' : 'warning';
    if (!rulesById.has(f.ruleId)) rulesById.set(f.ruleId, { id: f.ruleId, shortDescription: { text: `GateTest DB governance rule ${f.ruleId}` }, defaultConfiguration: { level }, properties: { cwe: f.cwe } });
    return { ruleId: f.ruleId, level, message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: toPosix(f.file) }, region: { startLine: f.line > 0 ? f.line : 1 } } }], properties: { severity: f.severity, cwe: f.cwe, model: f.model || null, field: f.field || null } };
  });
  return { $schema: SARIF_SCHEMA, version: '2.1.0', runs: [{ tool: { driver: { name: 'GateTest DB Governance Auditor', version: PKG_VERSION, informationUri: 'https://gatetest.io', rules: [...rulesById.entries()].sort((a, b) => cmpStr(a[0], b[0])).map(([, d]) => d) } }, results, properties: { verdict: report.verdict, schemaDigestSha256: report.schemaDigestSha256, notCheckedCount: (report.notChecked || []).length } }] };
}

function signDbGovernanceReport(report, privateKeyPem, keyId) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const derivedKeyId = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: report.subjectName || 'db-governance-audit', digest: { sha256: report.schemaDigestSha256 } }], predicateType: DB_GOVERNANCE_PREDICATE_TYPE, predicate: { verdict: report.verdict, exitCode: report.exitCode, schemaDigestSha256: report.schemaDigestSha256, reportDigestSha256: report.reportDigestSha256, filesAudited: report.inspectedFiles, modelsAudited: report.modelsAudited, findings: report.findings, notChecked: report.notChecked } }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || derivedKeyId, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDbGovernanceEnvelope(envelope, publicKeyPem, opts = {}) {
  const fail = (reason, status = 'invalid') => ({ verified: false, ok: false, status, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Ed25519 public key PEM is required', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${String(envelope.payloadType || '')}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or invalid canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope has no signatures');
  let pubKey; let expectedKeyId;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`); expectedKeyId = opts.keyId || keyIdForPublicKey(pubKey); }
  catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const candidates = opts.keyId ? envelope.signatures.filter((s) => s && typeof s === 'object' && safeEqualText(s.keyid, expectedKeyId)) : envelope.signatures;
  let matchedKeyId = null;
  for (const entry of candidates) {
    const sigBuf = entry && typeof entry === 'object' ? decodeStrictBase64(entry.sig) : null;
    if (sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf)) { matchedKeyId = entry.keyid || expectedKeyId; break; }
  }
  if (!matchedKeyId) return fail('Ed25519 DSSE signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== DB_GOVERNANCE_PREDICATE_TYPE) return fail('Unexpected in-toto statement or predicateType');
  const pred = statement.predicate;
  if (!pred || !VALID_VERDICTS.has(pred.verdict) || !SHA256_HEX_RE.test(String(pred.schemaDigestSha256 || ''))) return fail('Invalid DB governance predicate');
  if (!safeEqualText(pred.reportDigestSha256, sha256Hex(canonicalJson({ verdict: pred.verdict, schemaDigestSha256: pred.schemaDigestSha256, findings: pred.findings, notChecked: pred.notChecked })))) return fail('Predicate reportDigestSha256 mismatch');
  const hasBlocking = Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED');
  if (pred.verdict === 'PASSED' && (hasBlocking || !Array.isArray(pred.filesAudited) || pred.filesAudited.length === 0 || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0))) return fail('Predicate verdict contradicts findings/coverage');
  return { verified: true, ok: true, status: 'verified', keyId: matchedKeyId, verdict: pred.verdict, statement, reason: `Verified Ed25519 DSSE DB governance audit (keyid=${matchedKeyId}, verdict=${pred.verdict})` };
}

function auditDbGovernance(opts = {}) {
  const inspectedFiles = []; const findings = []; const notChecked = []; const targets = [];
  let modelsAudited = 0; let subjectName = 'db-governance-audit';
  if (opts.dir) { subjectName = path.basename(path.resolve(opts.dir)) || subjectName; const disc = discoverSchemaFiles(opts.dir); notChecked.push(...disc.notChecked); for (const f of disc.files) targets.push({ full: f.full, rel: f.rel, rootPrefix: disc.rootPrefix, explicit: false }); }
  for (const fp of Array.isArray(opts.files) ? opts.files : []) { const resolved = path.resolve(fp); targets.push({ full: resolved, rel: toPosix(path.basename(resolved)), rootPrefix: null, explicit: true }); }
  if (!opts.dir && targets.length === 0) notChecked.push({ path: '.', reason: 'no-targets-provided' });
  const seen = new Set();
  for (const t of targets) {
    if (seen.has(t.full)) continue;
    seen.add(t.full);
    const r = readRegularFileNoFollow(t.full, MAX_SCHEMA_BYTES, t.rootPrefix);
    if (!r.ok) { notChecked.push({ path: t.rel, reason: r.reason }); continue; }
    if (isPgHbaPath(t.rel)) {
      const pg = auditPgHbaContent(t.rel, r.content, findings);
      if (pg.rules === 0) { notChecked.push({ path: t.rel, reason: 'no-pg-hba-rules' }); continue; }
      inspectedFiles.push({ path: t.rel, format: pg.format, bytes: r.bytes, sha256: r.sha256, models: 0 });
      continue;
    }
    if (isPostgresConfPath(t.rel)) {
      const pg = auditPostgresConfContent(t.rel, r.content, findings);
      if (pg.settings === 0) { notChecked.push({ path: t.rel, reason: 'no-postgres-settings' }); continue; }
      inspectedFiles.push({ path: t.rel, format: pg.format, bytes: r.bytes, sha256: r.sha256, models: 0 });
      continue;
    }
    const parsed = t.rel.toLowerCase().endsWith('.json') ? parseJsonSchema(r.content) : parsePrismaSchema(r.content);
    if (parsed.skip && !t.explicit) continue;
    if (parsed.skip || parsed.error || (parsed.models.length === 0 && parsed.datasources.length === 0)) { notChecked.push({ path: t.rel, reason: parsed.error || (parsed.skip ? 'schema-json-missing-models' : 'no-models-or-datasources') }); continue; }
    modelsAudited += parsed.models.length; evaluateParsedSchema(t.rel, parsed, findings);
    inspectedFiles.push({ path: t.rel, format: parsed.format, bytes: r.bytes, sha256: r.sha256, models: parsed.models.length });
  }
  inspectedFiles.sort((a, b) => cmpStr(a.path, b.path));
  notChecked.sort((a, b) => cmpStr(a.path, b.path) || cmpStr(a.reason, b.reason));
  findings.sort((a, b) => cmpStr(a.file, b.file) || (a.line - b.line) || cmpStr(a.ruleId, b.ruleId) || cmpStr(a.model || '', b.model || '') || cmpStr(a.field || '', b.field || ''));
  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length; const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const verdict = blocking > 0 ? 'BLOCKED' : (inspectedFiles.length === 0 || notChecked.length > 0 ? 'NOT CHECKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const exitCode = verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0);
  const schemaDigestSha256 = sha256Hex(canonicalJson({ files: inspectedFiles.map((f) => ({ path: f.path, sha256: f.sha256 })), notChecked }));
  const reportDigestSha256 = sha256Hex(canonicalJson({ verdict, schemaDigestSha256, findings, notChecked }));
  const report = { schemaVersion: 1, subjectName, verdict, exitCode, schemaDigestSha256, reportDigestSha256, modelsAudited, counts: { blocking, advisory, notChecked: notChecked.length }, inspectedFiles, findings, notChecked };
  report.markdown = renderMarkdown(report);
  report.dsse = opts.privateKeyPem ? signDbGovernanceReport(report, opts.privateKeyPem, opts.keyId) : null;
  return report;
}

module.exports = { DB_GOVERNANCE_PREDICATE_TYPE, auditDbGovernance, toSarif, renderMarkdown, signDbGovernanceReport, verifyDbGovernanceEnvelope, readRegularFileNoFollow, atomicWriteNoFollow };
