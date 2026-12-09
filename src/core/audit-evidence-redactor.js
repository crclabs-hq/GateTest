'use strict';
/** Offline zero-egress audit-bundle redactor (HMAC-SHA256 pseudonyms) & Ed25519 DSSE certifier. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalJson, sha256Hex: sha256, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');
const { REDACT_RULES, isAuthTokenShape } = require('./redact');
const REDACTION_CERT_PREDICATE_TYPE = 'https://gatetest.io/schemas/audit-redaction-certificate/v1';
const MAX_BUNDLE_FILE_BYTES = 16 * 1024 * 1024;
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const CATEGORIES = Object.freeze(['EMAIL', 'BEARER_TOKEN', 'URL_CREDENTIAL', 'PRIVATE_IP', 'HOST_PATH', 'PEM_BLOCK', 'JSON_SECRET']);
const SENSITIVE_JSON_KEYS = new Set(['password', 'secret', 'apikey', 'accesstoken', 'refreshtoken', 'privatekey', 'clientsecret']);
const cloneCanonicalRules = (kind) => {
  const rules = REDACT_RULES.filter((r) => r.kind === kind).map((r) => new RegExp(r.re.source, r.re.flags));
  if (rules.length === 0) throw new Error(`Missing canonical REDACT_RULES entry for "${kind}"`);
  return Object.freeze(rules);
};
const [PEM_BLOCK_RE] = cloneCanonicalRules('pem_private_key');
const [URL_USERINFO_RE] = cloneCanonicalRules('url_credentials');
const AUTH_HEADER_RES = cloneCanonicalRules('auth_header');
const URL_QUERY_SECRET_RE = /([?&](?:access_token|api_key|apikey|password|secret|token)=)([^&#\s"'`<>[\]]+)/gi;
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8})(?![A-Za-z0-9._%+-])/g;
const PRIVATE_IP_RE = /(?<![0-9.])(?:10(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2}|192\.168(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2})(?![0-9.])/g;
const HOST_PATH_RE = /(?:(?<![A-Za-z0-9_])\/(?:Users|home)\/[A-Za-z0-9._-]{1,64}\/|(?<![A-Za-z0-9_])[A-Za-z]:\\Users\\[A-Za-z0-9._-]{1,64}\\)/g;
const RESIDUAL_PATTERNS = [[PEM_BLOCK_RE, 'PEM_BLOCK'], [URL_USERINFO_RE, 'URL_CREDENTIAL'], [URL_QUERY_SECRET_RE, 'URL_CREDENTIAL'], [EMAIL_RE, 'EMAIL'], [PRIVATE_IP_RE, 'PRIVATE_IP'], [HOST_PATH_RE, 'HOST_PATH']];
const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
const emptyCounts = () => ({ EMAIL: 0, BEARER_TOKEN: 0, URL_CREDENTIAL: 0, PRIVATE_IP: 0, HOST_PATH: 0, PEM_BLOCK: 0, JSON_SECRET: 0 });
const isSensitiveJsonKey = (k) => SENSITIVE_JSON_KEYS.has(String(k || '').toLowerCase().replace(/[_-]/g, ''));
const isJsonExt = (p) => /\.(?:json|sarif)$/i.test(String(p || ''));
const resolveSalt = (s) => (typeof s === 'string' && s.length > 0 ? s : crypto.randomBytes(32).toString('hex'));
const sumCounts = (c) => CATEGORIES.reduce((acc, cat) => acc + (c[cat] || 0), 0);
const mergeCounts = (dst, src) => { for (const cat of CATEGORIES) dst[cat] = (dst[cat] || 0) + (src[cat] || 0); return dst; };
const pseudonym = (category, rawValue, salt) => `[REDACTED:${category}:${crypto.createHmac('sha256', resolveSalt(salt)).update(String(rawValue)).digest('hex').slice(0, 10)}]`;

function redactText(input, opts = {}) {
  const salt = resolveSalt(opts.salt);
  const counts = opts.counts || emptyCounts();
  const bump = (cat) => { counts[cat] = (counts[cat] || 0) + 1; };
  let out = String(input ?? '').replace(PEM_BLOCK_RE, (m) => { bump('PEM_BLOCK'); return pseudonym('PEM_BLOCK', m, salt); });
  out = out.replace(URL_USERINFO_RE, (_, scheme, user, pass) => { bump('URL_CREDENTIAL'); return `${scheme}${pseudonym('URL_CREDENTIAL', `${user}:${pass}`, salt)}@`; });
  out = out.replace(URL_QUERY_SECRET_RE, (_, pfx, val) => { bump('URL_CREDENTIAL'); return `${pfx}${pseudonym('URL_CREDENTIAL', val, salt)}`; });
  for (const re of AUTH_HEADER_RES) {
    re.lastIndex = 0;
    out = out.replace(re, (full, pfx, tok) => {
      if (!isAuthTokenShape(pfx, tok)) return full;
      bump('BEARER_TOKEN');
      return `${pfx}${pseudonym('BEARER_TOKEN', tok, salt)}`;
    });
    re.lastIndex = 0;
  }
  out = out.replace(EMAIL_RE, (m) => { bump('EMAIL'); return pseudonym('EMAIL', m, salt); });
  out = out.replace(PRIVATE_IP_RE, (m) => { bump('PRIVATE_IP'); return pseudonym('PRIVATE_IP', m, salt); });
  out = out.replace(HOST_PATH_RE, () => { bump('HOST_PATH'); return '<HOME>/'; });
  return { text: out, counts, redactionCount: sumCounts(counts) };
}
function redactJsonNode(node, salt, counts) {
  if (typeof node === 'string') return redactText(node, { salt, counts }).text;
  if (Array.isArray(node)) return node.map((item) => redactJsonNode(item, salt, counts));
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const key of Object.keys(node)) {
    const val = node[key];
    if (isSensitiveJsonKey(key) && typeof val === 'string' && val.length > 0 && !val.startsWith('[REDACTED:')) { counts.JSON_SECRET += 1; out[key] = pseudonym('JSON_SECRET', val, salt); }
    else out[key] = redactJsonNode(val, salt, counts);
  }
  return out;
}
function redactJsonValue(value, opts = {}) {
  const counts = opts.counts || emptyCounts();
  return { value: redactJsonNode(value, resolveSalt(opts.salt), counts), counts, redactionCount: sumCounts(counts) };
}
function detectResidualText(text) {
  const hits = new Set();
  const str = String(text ?? '');
  for (const [re, cat] of RESIDUAL_PATTERNS) { re.lastIndex = 0; if (re.test(str)) hits.add(cat); re.lastIndex = 0; }
  for (const re of AUTH_HEADER_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(str)) !== null) { if (isAuthTokenShape(m[1], m[2])) { hits.add('BEARER_TOKEN'); break; } }
    re.lastIndex = 0;
    if (hits.has('BEARER_TOKEN')) break;
  }
  return [...hits];
}
function detectResidualJson(node, hits = new Set()) {
  if (typeof node === 'string') { for (const h of detectResidualText(node)) hits.add(h); return [...hits]; }
  if (Array.isArray(node)) { for (const item of node) detectResidualJson(item, hits); return [...hits]; }
  if (node && typeof node === 'object') {
    for (const key of Object.keys(node)) {
      const val = node[key];
      if (isSensitiveJsonKey(key) && typeof val === 'string' && val.length > 0 && !val.startsWith('[REDACTED:')) hits.add('JSON_SECRET');
      else detectResidualJson(val, hits);
    }
  }
  return [...hits];
}

function safeReadFile(filePath, allowedRootPrefix = null) {
  const resolved = path.resolve(filePath);
  let fd;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (st.size > MAX_BUNDLE_FILE_BYTES) return { ok: false, reason: 'file-too-large' };
    const realFile = fs.realpathSync(resolved);
    if (realFile !== path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved))) return { ok: false, reason: 'symlink-refused' };
    if (allowedRootPrefix !== null && allowedRootPrefix !== undefined) {
      if (typeof allowedRootPrefix !== 'string' || !allowedRootPrefix.trim() || allowedRootPrefix.includes('\0')) return { ok: false, reason: 'path-escape-refused' };
      const resolvedRoot = path.resolve(allowedRootPrefix);
      let realRoot;
      try { realRoot = fs.realpathSync(resolvedRoot); } catch { return { ok: false, reason: 'path-escape-refused' }; }
      const sepRoot = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
      if (!realFile.startsWith(sepRoot)) return { ok: false, reason: 'path-escape-refused' };
      const rel = path.relative(resolvedRoot, resolved);
      const expected = (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) ? path.join(realRoot, rel) : resolved;
      if (realFile !== expected) return { ok: false, reason: 'symlink-refused' };
    }
    const buf = fs.readFileSync(fd);
    if (buf.includes(0)) return { ok: false, reason: 'binary-file-skipped' };
    return { ok: true, buf, text: buf.toString('utf8'), bytes: buf.length, sha256: sha256(buf) };
  } catch (err) {
    return { ok: false, reason: err && err.code === 'ELOOP' ? 'symlink-refused' : (err && err.code === 'ENOENT' ? 'missing' : `read-error:${err && err.code ? err.code : 'unknown'}`) };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function safeWriteFileAtomic(destPath, content) {
  const resolved = path.resolve(destPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const realDir = fs.realpathSync(path.dirname(resolved));
  const tmpPath = path.join(realDir, `.gt-redact-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    fs.writeFileSync(fd, content);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* error-ok: temp cleanup best-effort */ }
    throw err;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  fs.renameSync(tmpPath, path.join(realDir, path.basename(resolved)));
}

function sanitizeLoadedFile(relPath, loaded, outPath, opts) {
  const counts = emptyCounts();
  let outputBuf;
  let residual = [];
  if (isJsonExt(relPath)) {
    let parsed;
    try { parsed = JSON.parse(loaded.text); } catch (err) {
      if (opts.strictJson) return { status: 'blocked', path: relPath, reason: `invalid-json:${err.message}`, leaks: ['INVALID_JSON'] };
      const t = redactText(loaded.text, { salt: opts.salt, counts });
      outputBuf = t.redactionCount === 0 ? loaded.buf : Buffer.from(t.text, 'utf8');
      residual = detectResidualText(outputBuf.toString('utf8'));
    }
    if (parsed !== undefined) {
      const j = redactJsonValue(parsed, { salt: opts.salt, counts });
      if (j.redactionCount === 0) { outputBuf = loaded.buf; residual = detectResidualJson(parsed); }
      else { const ser = `${JSON.stringify(j.value, null, 2)}\n`; outputBuf = Buffer.from(ser, 'utf8'); residual = detectResidualJson(JSON.parse(ser)); }
    }
  } else {
    const t = redactText(loaded.text, { salt: opts.salt, counts });
    outputBuf = t.redactionCount === 0 ? loaded.buf : Buffer.from(t.text, 'utf8');
    residual = detectResidualText(outputBuf.toString('utf8'));
  }
  if (residual.length > 0) return { status: 'blocked', path: relPath, reason: 'residual-sensitive-data', leaks: residual };
  safeWriteFileAtomic(outPath, outputBuf);
  return { status: 'ok', path: relPath, inputSha256: loaded.sha256, outputSha256: sha256(outputBuf), inputBytes: loaded.bytes, outputBytes: outputBuf.length, counts, redactionCount: sumCounts(counts) };
}

function buildReport({ subject, files, notChecked, leaks, counts, redactedAt, saltMode }) {
  files.sort((a, b) => a.path.localeCompare(b.path));
  notChecked.sort((a, b) => a.path.localeCompare(b.path));
  const verdict = leaks.length > 0 ? 'BLOCKED' : (files.length === 0 || notChecked.length > 0 ? 'NOT CHECKED' : 'PASSED');
  const exitCode = verdict === 'PASSED' ? 0 : (verdict === 'BLOCKED' ? 1 : 2);
  const digestOf = (k) => (files.length === 1 ? files[0][k] : (files.length > 1 ? sha256(canonicalJson(files.map((f) => ({ path: f.path, sha256: f[k] })))) : null));
  return { verdict, exitCode, subject, redactedAt, saltMode, inputDigestSha256: digestOf('inputSha256'), outputDigestSha256: digestOf('outputSha256'), redactionCount: sumCounts(counts), counts, files, notChecked, leaks };
}

function redactFile(inPath, outPath, opts = {}) {
  const redactedAt = opts.issuedAt || new Date().toISOString();
  const saltMode = typeof opts.salt === 'string' && opts.salt.length > 0 ? 'custom' : 'ephemeral';
  const rel = path.basename(String(inPath || 'file'));
  const base = { subject: rel, files: [], notChecked: [], leaks: [], counts: emptyCounts(), redactedAt, saltMode };
  if (!inPath || !outPath) return buildReport({ ...base, notChecked: [{ path: rel, reason: 'missing-path' }] });
  const loaded = safeReadFile(inPath);
  if (!loaded.ok) return buildReport({ ...base, notChecked: [{ path: rel, reason: loaded.reason }] });
  const res = sanitizeLoadedFile(rel, loaded, outPath, { salt: resolveSalt(opts.salt), strictJson: opts.strictJson === true });
  return res.status === 'blocked'
    ? buildReport({ ...base, leaks: [{ path: rel, categories: res.leaks, reason: res.reason }] })
    : buildReport({ ...base, files: [res], counts: res.counts });
}

function redactDirectory(inDir, outDir, opts = {}) {
  const redactedAt = opts.issuedAt || new Date().toISOString();
  const saltMode = typeof opts.salt === 'string' && opts.salt.length > 0 ? 'custom' : 'ephemeral';
  const salt = resolveSalt(opts.salt);
  const subject = path.basename(path.resolve(String(inDir || 'bundle')));
  const files = []; const notChecked = []; const leaks = []; const counts = emptyCounts();
  const resolvedIn = path.resolve(String(inDir || ''));
  let dirFd;
  try {
    dirFd = fs.openSync(resolvedIn, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!fs.fstatSync(dirFd).isDirectory()) { notChecked.push({ path: subject, reason: 'not-a-directory' }); return buildReport({ subject, files, notChecked, leaks, counts, redactedAt, saltMode }); }
  } catch (err) {
    notChecked.push({ path: subject, reason: err && err.code === 'ELOOP' ? 'symlink-refused' : (err && err.code === 'ENOENT' ? 'missing' : 'unreadable') });
    return buildReport({ subject, files, notChecked, leaks, counts, redactedAt, saltMode });
  } finally { if (dirFd !== undefined) fs.closeSync(dirFd); }
  const realRoot = fs.realpathSync(resolvedIn);
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const walk = (curDir, relDir) => {
    for (const entry of fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relPosix = relDir ? `${relDir}/${entry.name}` : entry.name;
      const fullPath = path.join(curDir, entry.name);
      if (entry.isSymbolicLink()) { notChecked.push({ path: relPosix, reason: 'symlink-refused' }); continue; }
      if (entry.isDirectory()) {
        const realSub = fs.realpathSync(fullPath);
        if (!realSub.startsWith(rootPrefix)) { notChecked.push({ path: relPosix, reason: 'path-escape-refused' }); continue; }
        walk(realSub, relPosix); continue;
      }
      if (!entry.isFile()) { notChecked.push({ path: relPosix, reason: 'not-regular-file' }); continue; }
      const loaded = safeReadFile(fullPath, rootPrefix);
      if (!loaded.ok) { notChecked.push({ path: relPosix, reason: loaded.reason }); continue; }
      const res = sanitizeLoadedFile(relPosix, loaded, path.join(path.resolve(outDir), ...relPosix.split('/')), { salt, strictJson: opts.strictJson === true });
      if (res.status === 'blocked') { leaks.push({ path: relPosix, categories: res.leaks, reason: res.reason }); continue; }
      mergeCounts(counts, res.counts);
      files.push(res);
    }
  };
  walk(realRoot, '');
  if (files.length === 0 && notChecked.length === 0 && leaks.length === 0) notChecked.push({ path: toPosix(subject), reason: 'empty-directory' });
  return buildReport({ subject, files, notChecked, leaks, counts, redactedAt, saltMode });
}

function signRedactionCertificate(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object') throw new TypeError('Redaction report must be an object');
  const effectiveKeyId = typeof keyId === 'string' && keyId.trim() ? keyId.trim() : undefined;
  return signDsseStatement(report, privateKeyPem, {
    predicateType: REDACTION_CERT_PREDICATE_TYPE,
    keyId: effectiveKeyId,
    subjects: [{ name: report.subject || 'audit-bundle', digest: { sha256: report.outputDigestSha256 || sha256(canonicalJson(report)) } }],
    buildPredicate: (r) => ({
      issuedAt: r.redactedAt || new Date().toISOString(), verdict: r.verdict,
      inputDigestSha256: r.inputDigestSha256 || null, outputDigestSha256: r.outputDigestSha256 || null,
      filesProcessed: Array.isArray(r.files) ? r.files.length : 0,
      redactionCount: Number.isInteger(r.redactionCount) ? r.redactionCount : 0,
      counts: r.counts || emptyCounts(), notChecked: Array.isArray(r.notChecked) ? r.notChecked : [], leaks: Array.isArray(r.leaks) ? r.leaks : [],
    }),
  });
}

function verifyRedactionCertificate(envelope, publicKeyPem, opts = {}) {
  const fail = (reason, verdict = 'BLOCKED', exitCode = 1, status = 'tampered') => ({ verified: false, ok: false, status, verdict, exitCode, reason });
  const res = verifyDsseStatement(envelope, publicKeyPem, { predicateType: REDACTION_CERT_PREDICATE_TYPE, requireKeyIdMatch: opts.requireKeyIdMatch });
  if (!res.ok) return res.status === 'not-checked' ? fail(res.reason, 'NOT CHECKED', 2, 'not-checked') : fail(res.reason);
  const pred = res.predicate;
  if (!VALID_VERDICTS.has(pred.verdict)) return fail('Invalid redaction certificate verdict');
  if (pred.verdict === 'PASSED' && (!(pred.filesProcessed > 0) || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0) || (Array.isArray(pred.leaks) && pred.leaks.length > 0))) return fail('Honesty violation: PASSED certificate cannot attest zero files, skipped items, or leaks');
  const exitCode = pred.verdict === 'PASSED' ? 0 : (pred.verdict === 'BLOCKED' ? 1 : 2);
  return { verified: true, ok: true, status: 'verified', verdict: pred.verdict, exitCode, keyId: res.keyId, predicateType: res.statement.predicateType, inputDigestSha256: pred.inputDigestSha256 || null, outputDigestSha256: pred.outputDigestSha256 || null, redactionCount: pred.redactionCount || 0, statement: res.statement, reason: `Verified Ed25519 DSSE Redaction Certificate (verdict=${pred.verdict}, files=${pred.filesProcessed})` };
}

module.exports = { REDACTION_CERT_PREDICATE_TYPE, CATEGORIES, pseudonym, redactText, redactJsonValue, detectResidualText, detectResidualJson, redactFile, redactDirectory, safeReadFile, safeWriteFileAtomic, signRedactionCertificate, verifyRedactionCertificate };
