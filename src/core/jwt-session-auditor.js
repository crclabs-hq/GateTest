'use strict';

/** Sovereign Offline JWT, Cookie-Flag & Session-Hardening Auditor (zero-egress, DSSE v1). */

const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { isExcludedDirAt, isAuditNonProdDir } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const JWT_AUDIT_PREDICATE_TYPE = 'https://gatetest.io/schemas/jwt-session-audit/v1';
const MAX_FILE_BYTES = 2 * 1024 * 1024, MAX_TTL_SECONDS = 86400, MIN_HMAC_SECRET_BYTES = 32;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/, B64URL_RE = /^[A-Za-z0-9_-]*$/, HMAC_ALG_RE = /^HS(?:256|384|512)$/i;
const WEAK_SECRET_RE = /(?:^|[-_.\s:])(?:changeme|change[-_]?me|secret|test|dev|password|passwd|default)(?:$|[-_.\s:0-9])/i;
const AUTH_COOKIE_RE = /(?:sess|sid|auth|token|jwt|login|identity|credential|oauth|sso|bearer|refresh|access|csrf|xsrf)/i;
const AUDIT_JSON_NAME_RE = /(?:jwt|session|auth|cookie|token|oauth|oidc)/i;
const SKIP_JSON_NAMES = new Set(['package.json', 'package-lock.json', 'tsconfig.json', 'jsconfig.json']);
const SESSION_KEYS = new Set(['jwt', 'token', 'tokens', 'cookies', 'setCookie', 'set-cookie', 'session', 'sessions', 'cookie', 'signingSecret', 'jwtSecret']);
const TOKEN_KEYS = new Set(['jwt', 'token', 'tokens', 'accessToken', 'idToken', 'refreshToken', 'sessionToken']);
const HEADER_EXTS = new Set(['.headers', '.http', '.hdr']);

const defRule = (id, name, severity, title, remediation) => Object.freeze({ id, name, severity, title, remediation });
const RULES = Object.freeze({
  'auth-bypass:jwt-alg-none': defRule('auth-bypass:jwt-alg-none', 'JwtAlgNone', 'BLOCKING', 'JWT uses alg "none", omits alg, or carries an empty signature', 'Enforce an explicit asymmetric or strong HMAC algorithm and require non-empty signatures.'),
  'auth-bypass:jwt-remote-header-url': defRule('auth-bypass:jwt-remote-header-url', 'JwtRemoteHeaderUrl', 'BLOCKING', 'JWT header specifies remote key URL (jku or x5u)', 'Reject jku/x5u headers and pin verification keys from a local trusted keystore.'),
  'auth-bypass:jwt-embedded-jwk': defRule('auth-bypass:jwt-embedded-jwk', 'JwtEmbeddedJwk', 'BLOCKING', 'JWT header embeds untrusted key material (jwk or x5c)', 'Strip embedded jwk/x5c headers and resolve keys exclusively by vetted kid.'),
  'auth-bypass:jwt-missing-claims-or-ttl': defRule('auth-bypass:jwt-missing-claims-or-ttl', 'JwtMissingClaimsOrTtl', 'ADVISORY', 'JWT omits exp/iss/aud or exceeds 24-hour TTL ceiling', 'Require exp (<= 86400s from iat), iss, and aud on every session token.'),
  'security:jwt-weak-secret': defRule('security:jwt-weak-secret', 'JwtWeakSecret', 'BLOCKING', 'HMAC JWT secret is shorter than 32 bytes or uses a default/weak literal', 'Use at least 32 bytes of cryptographically random key material or EdDSA/RS256.'),
  'web-headers:cookie-missing-flags': defRule('web-headers:cookie-missing-flags', 'CookieMissingFlags', 'BLOCKING', 'Session or auth cookie is missing HttpOnly, Secure, or SameSite', 'Set HttpOnly, Secure, and SameSite=Strict (or Lax) on all session cookies.'),
  'web-headers:cookie-samesite-none-insecure': defRule('web-headers:cookie-samesite-none-insecure', 'CookieSameSiteNoneInsecure', 'BLOCKING', 'Cookie sets SameSite=None without the Secure attribute', 'Always pair SameSite=None with Secure so the cookie is restricted to HTTPS.'),
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const failVerify = (reason, status = 'invalid') => ({ ok: false, status, reason });
const makeFinding = (rule, file, line, message, sev) => ({ rule, severity: sev || RULES[rule].severity, file, line: Math.max(1, line || 1), message, remediation: RULES[rule].remediation });
const decodeStrictBase64 = (b64) => { if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null; const buf = Buffer.from(b64, 'base64'); return buf.toString('base64') === b64 ? buf : null; };

function decodeBase64UrlJson(seg) {
  if (typeof seg !== 'string' || !seg || !B64URL_RE.test(seg)) return null;
  const norm = seg.replace(/-/g, '+').replace(/_/g, '/');
  try {
    const parsed = JSON.parse(Buffer.from(norm + '='.repeat((4 - (norm.length % 4)) % 4), 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; /* error-ok: non-JSON base64url segment */ }
}

function parseJwtToken(raw) {
  if (typeof raw !== 'string') return null;
  const parts = raw.trim().replace(/^Bearer\s+/i, '').split('.');
  if (parts.length !== 3 || !B64URL_RE.test(parts[2])) return null;
  const header = decodeBase64UrlJson(parts[0]), payload = decodeBase64UrlJson(parts[1]);
  return header && payload ? { header, payload, signature: parts[2] } : null;
}

function readFileSafe(filePath, rootReal) {
  let fd;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (err) {
    const sym = err && (err.code === 'ELOOP' || err.code === 'EMLINK');
    return { ok: false, code: sym ? 'SYMLINK_REJECTED' : (err && err.code) || 'READ_ERROR', reason: sym ? 'Symlink rejected (O_NOFOLLOW)' : (err && err.message) || 'Unreadable file' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', reason: 'Path is not a regular file' };
    if (st.size > MAX_FILE_BYTES) return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${MAX_FILE_BYTES} byte limit` };
    if (rootReal) { const real = fs.realpathSync(filePath); if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) return { ok: false, code: 'PATH_ESCAPE', reason: 'Resolved path escapes target root' }; }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), sha256: sha256Hex(buf), bytes: buf.length };
  } catch (err) { return { ok: false, code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable file' }; }
  finally { try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd cleanup */ } }
}

function auditDecodedJwt({ header, payload, signature }, file, line, ctx) {
  ctx.tokensAudited += 1;
  const alg = typeof header.alg === 'string' ? header.alg.trim() : '';
  if (!alg || alg.toLowerCase() === 'none' || !signature) ctx.findings.push(makeFinding('auth-bypass:jwt-alg-none', file, line, !signature ? 'JWT has an empty signature segment' : `JWT header specifies insecure or missing alg "${alg || 'missing'}"`));
  const remoteKey = (header.jku !== undefined && header.jku !== null && String(header.jku).trim()) ? 'jku' : ((header.x5u !== undefined && header.x5u !== null && String(header.x5u).trim()) ? 'x5u' : null);
  if (remoteKey) ctx.findings.push(makeFinding('auth-bypass:jwt-remote-header-url', file, line, `JWT header contains remote key URL parameter "${remoteKey}"`));
  const embeddedKey = (header.jwk !== undefined && header.jwk !== null) ? 'jwk' : ((Array.isArray(header.x5c) ? header.x5c.length > 0 : header.x5c !== undefined && header.x5c !== null) ? 'x5c' : null);
  if (embeddedKey) ctx.findings.push(makeFinding('auth-bypass:jwt-embedded-jwk', file, line, `JWT header embeds untrusted key material via "${embeddedKey}"`));
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) ctx.findings.push(makeFinding('auth-bypass:jwt-missing-claims-or-ttl', file, line, 'JWT payload is missing a numeric exp claim', 'BLOCKING'));
  else if (typeof payload.iat === 'number' && Number.isFinite(payload.iat) && (payload.exp - payload.iat) > MAX_TTL_SECONDS) ctx.findings.push(makeFinding('auth-bypass:jwt-missing-claims-or-ttl', file, line, `JWT lifetime (${payload.exp - payload.iat}s) exceeds ${MAX_TTL_SECONDS}s maximum`, 'ADVISORY'));
  const hasIss = typeof payload.iss === 'string' && payload.iss.trim().length > 0;
  const hasAud = Array.isArray(payload.aud) ? payload.aud.length > 0 : (typeof payload.aud === 'string' && payload.aud.trim().length > 0);
  if (!hasIss || !hasAud) ctx.findings.push(makeFinding('auth-bypass:jwt-missing-claims-or-ttl', file, line, `JWT payload is missing required claim(s): ${[!hasIss ? 'iss' : null, !hasAud ? 'aud' : null].filter(Boolean).join(', ')}`, 'ADVISORY'));
}

function recordCookieFlags(kind, name, httpOnly, secure, sameSite, checkMissing, file, line, ctx) {
  ctx.cookiesAudited += 1;
  if (sameSite === 'none' && !secure) ctx.findings.push(makeFinding('web-headers:cookie-samesite-none-insecure', file, line, `${kind} "${name}" sets SameSite=None without Secure`));
  if (checkMissing) {
    const missing = [!httpOnly ? 'HttpOnly' : null, !secure ? 'Secure' : null, !sameSite ? 'SameSite' : null].filter(Boolean);
    if (missing.length) ctx.findings.push(makeFinding('web-headers:cookie-missing-flags', file, line, `${kind} "${name}" is missing flag(s): ${missing.join(', ')}`));
  }
}

function auditSetCookieHeader(headerVal, file, line, ctx, forceSession) {
  if (typeof headerVal !== 'string' || !headerVal.trim()) return;
  const parts = headerVal.split(';').map((p) => p.trim()).filter(Boolean), name = parts.length ? parts[0].split('=')[0].trim() : '';
  if (!name) return;
  let httpOnly = false, secure = false, sameSite = '';
  for (let i = 1; i < parts.length; i += 1) {
    const eq = parts[i].indexOf('='), attr = (eq === -1 ? parts[i] : parts[i].slice(0, eq)).trim().toLowerCase();
    if (attr === 'httponly') httpOnly = true;
    else if (attr === 'secure') secure = true;
    else if (attr === 'samesite') sameSite = (eq === -1 ? '' : parts[i].slice(eq + 1).trim()).toLowerCase();
  }
  recordCookieFlags('Cookie', name, httpOnly, secure, sameSite, forceSession || AUTH_COOKIE_RE.test(name), file, line, ctx);
}

function auditCookieConfig(obj, label, file, line, ctx) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : label;
  const rawSs = obj.sameSite !== undefined ? obj.sameSite : obj.samesite;
  const sameSite = typeof rawSs === 'string' ? rawSs.trim().toLowerCase() : (rawSs === true ? 'strict' : '');
  recordCookieFlags('Cookie config', name, obj.httpOnly === true || obj.httponly === true, obj.secure === true, sameSite, true, file, line, ctx);
}

const hasSessionStructure = (val, depth = 0) => (!val || typeof val !== 'object' || depth > 4) ? false : (Array.isArray(val) ? val.some((i) => hasSessionStructure(i, depth + 1)) : Object.keys(val).some((k) => SESSION_KEYS.has(k) || hasSessionStructure(val[k], depth + 1)));

function auditJsonObject(node, file, ctx, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return;
  if (Array.isArray(node)) { for (const item of node) auditJsonObject(item, file, ctx, depth + 1); return; }
  const algs = [node.alg, node.algorithm, ...(Array.isArray(node.algorithms) ? node.algorithms : [])].filter((a) => typeof a === 'string');
  let hasHmac = false;
  for (const a of algs) {
    if (a.trim().toLowerCase() === 'none') { ctx.configChecked = true; ctx.configsAudited += 1; ctx.findings.push(makeFinding('auth-bypass:jwt-alg-none', file, 1, 'JWT configuration permits algorithm "none"')); }
    if (HMAC_ALG_RE.test(a.trim())) hasHmac = true;
  }
  for (const secKey of ['secret', 'signingSecret', 'jwtSecret']) {
    if (typeof node[secKey] === 'string' && (hasHmac || !algs.length)) {
      ctx.configChecked = true; ctx.configsAudited += 1;
      if (Buffer.byteLength(node[secKey], 'utf8') < MIN_HMAC_SECRET_BYTES || WEAK_SECRET_RE.test(node[secKey])) ctx.findings.push(makeFinding('security:jwt-weak-secret', file, 1, `JWT config "${secKey}" is weak (<${MIN_HMAC_SECRET_BYTES} bytes or default literal)`));
    }
  }
  for (const [key, val] of Object.entries(node)) {
    if (TOKEN_KEYS.has(key)) {
      for (const t of Array.isArray(val) ? val : [val]) {
        if (typeof t === 'string') { const dec = parseJwtToken(t); if (dec) auditDecodedJwt(dec, file, 1, ctx); }
        else if (t && typeof t === 'object') auditJsonObject(t, file, ctx, depth + 1);
      }
    } else if (key === 'setCookie' || key === 'set-cookie') {
      for (const h of Array.isArray(val) ? val : [val]) if (typeof h === 'string') auditSetCookieHeader(h, file, 1, ctx, true);
    } else if (key === 'cookie' && val && typeof val === 'object' && !Array.isArray(val)) {
      auditCookieConfig(val, 'cookie', file, 1, ctx);
    } else if (key === 'cookies' && val && typeof val === 'object') {
      if (Array.isArray(val)) for (const c of val) typeof c === 'string' ? auditSetCookieHeader(c, file, 1, ctx, true) : auditCookieConfig(c, (c && c.name) || 'cookies', file, 1, ctx);
      else if ('httpOnly' in val || 'secure' in val || 'sameSite' in val) auditCookieConfig(val, 'cookies', file, 1, ctx);
      else for (const [ck, cv] of Object.entries(val)) typeof cv === 'string' ? auditSetCookieHeader(cv, file, 1, ctx, true) : auditCookieConfig(cv, ck, file, 1, ctx);
    } else if (val && typeof val === 'object') auditJsonObject(val, file, ctx, depth + 1);
  }
}

function auditFileContent(content, relPath, ext, ctx, explicit) {
  const bTok = ctx.tokensAudited, bCook = ctx.cookiesAudited, bFind = ctx.findings.length;
  ctx.configChecked = false;
  if (ext === '.jwt') { content.split(/\r?\n/).forEach((ln, i) => { const d = parseJwtToken(ln); if (d) auditDecodedJwt(d, relPath, i + 1, ctx); }); return ctx.tokensAudited > bTok; }
  if (HEADER_EXTS.has(ext)) {
    content.split(/\r?\n/).forEach((ln, i) => {
      const sc = /^set-cookie\s*:\s*(.+)$/i.exec(ln), auth = /^authorization\s*:\s*bearer\s+(\S+)/i.exec(ln);
      if (sc) auditSetCookieHeader(sc[1], relPath, i + 1, ctx, false);
      if (auth) { const d = parseJwtToken(auth[1]); if (d) auditDecodedJwt(d, relPath, i + 1, ctx); }
    });
    return ctx.tokensAudited > bTok || ctx.cookiesAudited > bCook;
  }
  if (ext === '.har' || ext === '.json') {
    let parsed;
    try { parsed = JSON.parse(content); } catch { return false; /* error-ok: skip non-JSON */ }
    if (ext === '.har' || (parsed && parsed.log && Array.isArray(parsed.log.entries))) {
      for (const entry of (parsed.log && parsed.log.entries) || []) {
        for (const h of (entry && entry.response && entry.response.headers) || []) if (h && String(h.name || '').toLowerCase() === 'set-cookie') auditSetCookieHeader(h.value, relPath, 1, ctx, false);
        for (const h of (entry && entry.request && entry.request.headers) || []) if (h && String(h.name || '').toLowerCase() === 'authorization' && /^bearer\s+/i.test(String(h.value || ''))) { const d = parseJwtToken(h.value); if (d) auditDecodedJwt(d, relPath, 1, ctx); }
      }
      return ctx.tokensAudited > bTok || ctx.cookiesAudited > bCook;
    }
    const base = path.basename(relPath);
    if (!explicit && !AUDIT_JSON_NAME_RE.test(base) && !hasSessionStructure(parsed)) return false;
    auditJsonObject(parsed, relPath, ctx);
    return ctx.configChecked || ctx.tokensAudited > bTok || ctx.cookiesAudited > bCook || ctx.findings.length > bFind;
  }
  return false;
}

function collectCandidateFiles(targetPath) {
  let rootReal;
  try { rootReal = fs.realpathSync(targetPath); } catch (err) { return { rootReal: null, files: [], notChecked: [{ path: targetPath, code: (err && err.code) || 'MISSING_TARGET', reason: 'Target path is missing or unreadable' }] }; }
  if (fs.statSync(rootReal).isFile()) return { rootReal, files: [{ absPath: rootReal, relPath: path.basename(rootReal), explicit: true }], notChecked: [] };
  const files = [], notChecked = [];
  const walk = (dir, ancestors) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch (err) { notChecked.push({ path: ancestors.join('/') || '.', code: (err && err.code) || 'READ_ERROR', reason: 'Unreadable directory' }); return; }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!isExcludedDirAt(ancestors, e.name) && !isAuditNonProdDir(ancestors, e.name)) walk(full, [...ancestors, e.name]); }
      else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (ext === '.json' && SKIP_JSON_NAMES.has(e.name.toLowerCase())) continue;
        if (ext === '.jwt' || ext === '.har' || ext === '.json' || HEADER_EXTS.has(ext)) files.push({ absPath: full, relPath: [...ancestors, e.name].join('/'), explicit: false });
      }
    }
  };
  walk(rootReal, []);
  return { rootReal, files, notChecked };
}

function auditTarget(targetPath, opts = {}) {
  const disc = collectCandidateFiles(targetPath), ctx = { findings: [], tokensAudited: 0, cookiesAudited: 0, configsAudited: 0, configChecked: false }, files = [], notChecked = [...disc.notChecked];
  for (const item of disc.files) {
    const read = readFileSafe(item.absPath, disc.rootReal);
    if (!read.ok) { notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    if (auditFileContent(read.content, item.relPath, path.extname(item.relPath).toLowerCase(), ctx, item.explicit)) files.push({ path: item.relPath, sha256: read.sha256, bytes: read.bytes });
  }
  ctx.findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule) || a.message.localeCompare(b.message));
  const blocking = ctx.findings.filter((f) => f.severity === 'BLOCKING').length, advisory = ctx.findings.filter((f) => f.severity === 'ADVISORY').length;
  const auditedSomething = files.length > 0 && (ctx.tokensAudited > 0 || ctx.cookiesAudited > 0 || ctx.configsAudited > 0);
  const status = !auditedSomething ? 'NOT CHECKED' : (blocking ? 'BLOCKED' : (advisory ? 'ADVISORY' : 'PASSED'));
  const reason = status === 'NOT CHECKED' ? (notChecked.length ? `Audit incomplete: ${notChecked.length} path(s) could not be checked` : 'No JWT, session config, HAR, or cookie header files found')
    : (status === 'BLOCKED' ? `Detected ${blocking} blocking JWT/session hardening finding(s)` : (status === 'ADVISORY' ? `Detected ${advisory} advisory JWT claim/TTL finding(s)` : `Audited ${files.length} file(s) with 0 blocking and 0 advisory findings`));
  return {
    schemaVersion: '1.0.0', predicateType: JWT_AUDIT_PREDICATE_TYPE, generatedAt: opts.generatedAt || new Date().toISOString(),
    target: path.basename(path.resolve(targetPath)), status, reason, files, findings: ctx.findings, notChecked,
    summary: { filesAudited: files.length, tokensAudited: ctx.tokensAudited, cookiesAudited: ctx.cookiesAudited, blocking, advisory },
  };
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = ['# GateTest JWT & Session Hardening Audit', '', `- **Status:** \`${report.status}\``, `- **Reason:** ${report.reason}`, `- **Summary:** ${s.filesAudited} file(s), ${s.tokensAudited} token(s), ${s.cookiesAudited} cookie(s) | ${s.blocking} blocking, ${s.advisory} advisory`, ''];
  if ((report.findings || []).length) lines.push('## Findings', '', '| Severity | Rule | Location | Message |', '| --- | --- | --- | --- |', ...report.findings.map((f) => `| ${f.severity} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message} |`), '');
  return lines.join('\n');
}

const formatSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest JWT & Session Auditor', informationUri: 'https://gatetest.io', rules: Object.values(RULES).map((r) => ({ id: r.id, name: r.name, shortDescription: { text: r.title }, help: { text: r.remediation }, defaultConfiguration: { level: r.severity === 'BLOCKING' ? 'error' : 'warning' } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.severity === 'BLOCKING' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: Math.max(1, f.line || 1) } } }] })),
  }],
});

function signDsse(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object' || !privateKeyPem) throw new TypeError('report object and Ed25519 private key PEM are required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const subject = (report.files || []).length ? report.files.map((f) => ({ name: f.path, digest: { sha256: f.sha256 } })) : [{ name: report.target || 'jwt-session-audit', digest: { sha256: sha256Hex(canonicalJson(report)) } }];
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject, predicateType: JWT_AUDIT_PREDICATE_TYPE, predicate: report }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsse(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return failVerify('Invalid DSSE envelope');
  if (!publicKeyPem) return failVerify('No public key provided', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return failVerify(`Unsupported payloadType: ${envelope.payloadType}`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return failVerify('Malformed DSSE payload or missing signatures');
  let pubKey, statement;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return failVerify(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`); } catch (err) { return failVerify(`Invalid public key: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.find((e) => { const sb = e && decodeStrictBase64(e.sig); if (!sb || sb.length !== 64) return false; try { return crypto.verify(null, pae, pubKey, sb); } catch { return false; /* error-ok: signature rejected */ } });
  if (!matched) return failVerify('DSSE Ed25519 signature verification failed');
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return failVerify(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== JWT_AUDIT_PREDICATE_TYPE || !statement.predicate || typeof statement.predicate.status !== 'string') return failVerify('Statement type, predicateType, or status invalid');
  return { ok: true, status: 'verified', reportStatus: statement.predicate.status, keyId: matched.keyid || keyIdForPublicKey(pubKey), statement, report: statement.predicate };
}

module.exports = { JWT_AUDIT_PREDICATE_TYPE, RULES, parseJwtToken, auditTarget, formatMarkdown, formatSarif, signDsse, verifyDsse };
