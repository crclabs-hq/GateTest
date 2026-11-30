'use strict';

/**
 * Defensive Local Staging Auth-Boundary & File-Integrity Verifier (zero-egress, local-only):
 * SHA-256 baselines (WALK_EXCLUDES, O_NOFOLLOW, fstatSync, realpathSync), token-based
 * wp-config.php audit (tokenizePhp), loopback-only GET/HEAD auth-guard checks, and Ed25519 DSSE.
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const url = require('url');
const { tokenizePhp } = require('./ast-php-lexer');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDirAt } = require('./walk-excludes');

const SCHEMA_VERSION = '1.0.0';
const STAGING_PREDICATE_TYPE = 'https://gatetest.io/attestations/staging-integrity/v1';
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const ALLOWED_METHODS = new Set(['GET', 'HEAD']);
const LOGIN_LOCATION_HINTS = ['/login', '/wp-login', '/signin', '/sign-in', '/auth', '/sso', '/oauth'];
const WP_KEY_CONSTANTS = Object.freeze(['AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT']);
const WEAK_KEY_PHRASES = Object.freeze(['put your unique phrase here', 'changeme', 'change-me', 'replace-me', 'your-secret-key', 'example-key', 'default-key', 'secret', 'password']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

const cmpCodepoints = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const toPosixRel = (root, full) => path.relative(root, full).split(path.sep).join('/');
const taggedErr = (msg, code) => Object.assign(new Error(msg), { code });
const mkFinding = (ruleId, status, message, extra) => ({ ruleId, severity: status === 'BLOCKED' ? 'error' : 'warning', status, ...extra, message });
const isContained = (rootReal, targetReal) => targetReal === rootReal || targetReal.startsWith(rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`);
const isSafeRelPosix = (rel) => typeof rel === 'string' && Boolean(rel) && !rel.startsWith('/') && !rel.includes('\\') && !rel.includes('\0') && !rel.split('/').some((s) => !s || s === '.' || s === '..');

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function readRegularFileContained(filePath, rootReal, maxBytes) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'ENOTREG', reason: 'Not a regular file' };
    if (!isContained(rootReal, fs.realpathSync(filePath))) return { ok: false, code: 'EESCAPE', reason: 'Resolved file path escapes target root' };
    if (st.size > maxBytes) return { ok: false, code: 'EFBIG', reason: `File exceeds maxFileBytes (${st.size} > ${maxBytes})` };
    const buf = fs.readFileSync(fd);
    return { ok: true, sha256: sha256Hex(buf), bytes: buf.length };
  } finally {
    fs.closeSync(fd);
  }
}

function resolveTargetDir(targetDir) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) return { ok: false, code: 'EINVAL', reason: 'targetDir must be a non-empty string' };
  const abs = path.resolve(targetDir);
  let st;
  try { st = fs.lstatSync(abs); } catch (err) {
    return { ok: false, code: (err && err.code) || 'ENOENT', reason: `Cannot stat targetDir: ${err.message}` };
  }
  if (st.isSymbolicLink()) return { ok: false, code: 'ELOOP', reason: 'Target directory symlink refused' };
  if (!st.isDirectory()) return { ok: false, code: 'ENOTDIR', reason: 'Target path is not a directory' };
  try { return { ok: true, rootReal: fs.realpathSync(abs) }; } catch (err) {
    return { ok: false, code: (err && err.code) || 'EIO', reason: `Cannot resolve targetDir: ${err.message}` };
  }
}

function walkContainedDirectory(rootReal, opts = {}) {
  const maxBytes = typeof opts.maxFileBytes === 'number' && opts.maxFileBytes > 0 ? opts.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
  const extraExcludes = new Set(Array.isArray(opts.excludeDirs) ? opts.excludeDirs : []);
  const entries = [];
  const notChecked = [];

  const walk = (curDir, ancestors) => {
    let dirEntries;
    try { dirEntries = fs.readdirSync(curDir, { withFileTypes: true }); } catch (err) {
      notChecked.push({ path: toPosixRel(rootReal, curDir) || '.', code: (err && err.code) || 'EACCES', reason: `Unreadable directory: ${err.message}` });
      return;
    }
    dirEntries.sort((a, b) => cmpCodepoints(a.name, b.name));
    for (const ent of dirEntries) {
      const full = path.join(curDir, ent.name);
      const rel = toPosixRel(rootReal, full);
      if (ent.isSymbolicLink()) { notChecked.push({ path: rel, code: 'ELOOP', reason: 'Symlink refused during integrity walk' }); continue; }
      if (ent.isDirectory()) {
        if (isExcludedDirAt(ancestors, ent.name) || extraExcludes.has(ent.name)) continue;
        let subReal;
        try { subReal = fs.realpathSync(full); } catch (err) {
          notChecked.push({ path: rel, code: (err && err.code) || 'EIO', reason: `Cannot resolve directory: ${err.message}` });
          continue;
        }
        if (!isContained(rootReal, subReal)) { notChecked.push({ path: rel, code: 'EESCAPE', reason: 'Directory escapes target root' }); continue; }
        walk(subReal, ancestors.concat(ent.name));
        continue;
      }
      if (!ent.isFile()) { notChecked.push({ path: rel, code: 'ENOTREG', reason: 'Non-regular filesystem entry refused' }); continue; }
      try {
        const res = readRegularFileContained(full, rootReal, maxBytes);
        if (!res.ok) notChecked.push({ path: rel, code: res.code, reason: res.reason });
        else entries.push({ path: rel, sha256: res.sha256, bytes: res.bytes });
      } catch (err) {
        notChecked.push({ path: rel, code: (err && err.code) || 'EIO', reason: `Refused or unreadable file: ${err.message}` });
      }
    }
  };

  walk(rootReal, []);
  entries.sort((a, b) => cmpCodepoints(a.path, b.path));
  notChecked.sort((a, b) => cmpCodepoints(a.path, b.path));
  return { entries, notChecked };
}

function buildIntegrityBaseline(targetDir, opts = {}) {
  const resolved = resolveTargetDir(targetDir);
  if (!resolved.ok) {
    return {
      ok: false, status: 'NOT CHECKED', schemaVersion: SCHEMA_VERSION, files: {}, fileCount: 0, totalBytes: 0,
      baselineSha256: null, notChecked: [{ path: '.', code: resolved.code, reason: resolved.reason }], reason: resolved.reason,
    };
  }
  const { entries, notChecked } = walkContainedDirectory(resolved.rootReal, opts);
  const files = {};
  let totalBytes = 0;
  for (const item of entries) { files[item.path] = { sha256: item.sha256, bytes: item.bytes }; totalBytes += item.bytes; }
  const baselineSha256 = sha256Hex(canonicalJson({ schemaVersion: SCHEMA_VERSION, files }));
  const clean = notChecked.length === 0;
  return { ok: clean, status: clean ? 'PASSED' : 'NOT CHECKED', schemaVersion: SCHEMA_VERSION, files, fileCount: entries.length, totalBytes, baselineSha256, notChecked };
}

function validateBaselineSchema(baseline) {
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) return 'Baseline must be an object';
  if (baseline.schemaVersion !== SCHEMA_VERSION) return `Unsupported baseline schemaVersion "${baseline.schemaVersion}"`;
  if (!baseline.files || typeof baseline.files !== 'object' || Array.isArray(baseline.files)) return 'Baseline missing files map';
  for (const [rel, meta] of Object.entries(baseline.files)) {
    if (!isSafeRelPosix(rel)) return `Unsafe relative path in baseline: "${rel}"`;
    if (!meta || typeof meta !== 'object' || !HEX64_RE.test(String(meta.sha256 || ''))
      || !Number.isInteger(meta.bytes) || meta.bytes < 0) return `Malformed baseline entry for "${rel}"`;
  }
  return null;
}

function verifyIntegrityBaseline(targetDir, baseline, opts = {}) {
  const schemaErr = validateBaselineSchema(baseline);
  if (schemaErr) {
    return { ok: false, status: 'NOT CHECKED', modified: [], added: [], missing: [], refusedSymlinks: [], notChecked: [], findings: [], reason: schemaErr };
  }
  const resolved = resolveTargetDir(targetDir);
  if (!resolved.ok) {
    const isLink = resolved.code === 'ELOOP' || resolved.code === 'EESCAPE';
    const entry = { path: '.', code: resolved.code, reason: resolved.reason };
    return {
      ok: false, status: isLink ? 'BLOCKED' : 'NOT CHECKED', modified: [], added: [], missing: [],
      refusedSymlinks: isLink ? [entry] : [], notChecked: [entry],
      findings: isLink ? [mkFinding('staging-integrity:symlink-refused', 'BLOCKED', resolved.reason, { path: '.' })] : [],
      reason: resolved.reason,
    };
  }
  const { entries, notChecked } = walkContainedDirectory(resolved.rootReal, opts);
  const liveMap = new Map(entries.map((e) => [e.path, e]));
  const baseKeys = Object.keys(baseline.files).sort(cmpCodepoints);
  const baseSet = new Set(baseKeys);
  const modified = []; const added = []; const missing = []; const findings = [];
  const refusedSymlinks = notChecked.filter((n) => n.code === 'ELOOP' || n.code === 'EESCAPE');

  for (const rel of baseKeys) {
    const expected = baseline.files[rel];
    const actual = liveMap.get(rel);
    if (!actual) {
      missing.push({ path: rel, expectedSha256: expected.sha256, expectedBytes: expected.bytes });
      findings.push(mkFinding('staging-integrity:file-missing', 'BLOCKED', `Baseline file missing: ${rel}`, { path: rel }));
    } else if (actual.bytes !== expected.bytes || !safeHexEqual(actual.sha256, expected.sha256)) {
      modified.push({ path: rel, expectedSha256: expected.sha256, actualSha256: actual.sha256, expectedBytes: expected.bytes, actualBytes: actual.bytes });
      findings.push(mkFinding('staging-integrity:file-modified', 'BLOCKED', `File digest drift detected: ${rel}`, { path: rel }));
    }
  }
  for (const item of entries) {
    if (!baseSet.has(item.path)) {
      added.push({ path: item.path, sha256: item.sha256, bytes: item.bytes });
      findings.push(mkFinding('staging-integrity:file-added', 'BLOCKED', `Unexpected added file detected: ${item.path}`, { path: item.path }));
    }
  }
  for (const ref of refusedSymlinks) {
    findings.push(mkFinding('staging-integrity:symlink-refused', 'BLOCKED', `${ref.reason}: ${ref.path}`, { path: ref.path }));
  }
  const hasDrift = modified.length > 0 || added.length > 0 || missing.length > 0 || refusedSymlinks.length > 0;
  const status = hasDrift ? 'BLOCKED' : (notChecked.length > 0 ? 'NOT CHECKED' : 'PASSED');
  return { ok: status === 'PASSED', status, checkedFiles: entries.length, baselineFiles: baseKeys.length, modified, added, missing, refusedSymlinks, notChecked, findings };
}

function interpretPhpBool(tokens, idx) {
  const tok = tokens[idx];
  if (!tok) return null;
  if (tok.type === 'punct' && tok.value === '!' && tokens[idx + 1]) {
    const inner = interpretPhpBool(tokens, idx + 1);
    return inner === null ? null : !inner;
  }
  if (tok.type === 'ident') return tok.value.toLowerCase() === 'true' ? true : (tok.value.toLowerCase() === 'false' ? false : null);
  if (tok.type === 'number') return tok.value === '1' ? true : (tok.value === '0' ? false : null);
  return null;
}

function isWeakWpSecret(val) {
  if (typeof val !== 'string') return true;
  const trimmed = val.trim();
  if (trimmed.length < 16 || new Set(trimmed).size < 6) return true;
  const low = trimmed.toLowerCase();
  return WEAK_KEY_PHRASES.some((p) => low.includes(p));
}

function auditWpConfigHardening(source, opts = {}) {
  if (typeof source !== 'string' || !source.trim()) return { ok: false, status: 'NOT CHECKED', findings: [], reason: 'Empty or non-string wp-config.php source' };
  const tokens = tokenizePhp(source);
  if (!tokens.length) return { ok: false, status: 'NOT CHECKED', findings: [], reason: 'No PHP tokens found in wp-config.php source' };

  const defines = new Map();
  let tablePrefix = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'ident' && t.value.toLowerCase() === 'define' && tokens[i + 1] && tokens[i + 1].value === '('
      && tokens[i + 2] && tokens[i + 2].type === 'string' && tokens[i + 3] && tokens[i + 3].value === ',' && tokens[i + 4]) {
      if (!defines.has(tokens[i + 2].value)) {
        defines.set(tokens[i + 2].value, { line: t.line, boolVal: interpretPhpBool(tokens, i + 4), strVal: tokens[i + 4].type === 'string' ? tokens[i + 4].value : null });
      }
    } else if (t.type === 'var' && t.value === '$table_prefix'
      && tokens[i + 1] && tokens[i + 1].value === '=' && tokens[i + 2] && tokens[i + 2].type === 'string') {
      tablePrefix = { value: tokens[i + 2].value, line: t.line };
    }
  }

  const findings = [];
  const debugDisplay = defines.get('WP_DEBUG_DISPLAY');
  if (debugDisplay && debugDisplay.boolVal === true) {
    findings.push(mkFinding('wp-config:debug-display-enabled', 'BLOCKED', 'WP_DEBUG_DISPLAY is enabled (true).', { line: debugDisplay.line }));
  }
  const disallowEdit = defines.get('DISALLOW_FILE_EDIT');
  if (!disallowEdit || disallowEdit.boolVal !== true) {
    findings.push(mkFinding('wp-config:disallow-file-edit', opts.strict === true ? 'BLOCKED' : 'ADVISORY', 'DISALLOW_FILE_EDIT is missing or false.', { line: disallowEdit ? disallowEdit.line : 1 }));
  }
  const forceSsl = defines.get('FORCE_SSL_ADMIN');
  if (!forceSsl || forceSsl.boolVal !== true) {
    findings.push(mkFinding('wp-config:force-ssl-admin', 'ADVISORY', 'FORCE_SSL_ADMIN is missing or false.', { line: forceSsl ? forceSsl.line : 1 }));
  }
  if (tablePrefix && tablePrefix.value.toLowerCase() === 'wp_') {
    findings.push(mkFinding('wp-config:default-table-prefix', 'ADVISORY', 'Default $table_prefix = "wp_" detected.', { line: tablePrefix.line }));
  }
  for (const keyName of WP_KEY_CONSTANTS) {
    const def = defines.get(keyName);
    if (def && (def.strVal === null || isWeakWpSecret(def.strVal))) {
      findings.push(mkFinding('wp-config:weak-auth-key', 'BLOCKED', `${keyName} uses a placeholder or weak value.`, { line: def.line, constant: keyName }));
    }
  }
  const hasBlocked = findings.some((f) => f.status === 'BLOCKED');
  return { ok: !hasBlocked, status: hasBlocked ? 'BLOCKED' : (findings.length ? 'ADVISORY' : 'PASSED'), findings, inspectedDefines: defines.size };
}

function assertLoopbackBaseUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr.trim()) throw taggedErr('Loopback base URL must be a non-empty string', 'EINVALIDURL');
  let parsed;
  try { parsed = new URL(urlStr); } catch (err) { throw taggedErr(`Invalid loopback base URL "${urlStr}": ${err.message}`, 'EINVALIDURL'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw taggedErr(`Unsupported protocol "${parsed.protocol}"`, 'ENONLOOPBACK');
  if (parsed.username || parsed.password) throw taggedErr('Credentials in staging base URL are refused', 'ENONLOOPBACK');
  const rawHost = parsed.hostname.toLowerCase();
  const bareHost = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (!LOOPBACK_HOSTS.has(bareHost)) throw taggedErr(`Non-loopback host "${parsed.hostname}" refused; only 127.0.0.1, ::1, and localhost are permitted`, 'ENONLOOPBACK');
  return parsed.href.replace(/\/+$/, '');
}

function probeLoopbackHttp(targetUrl, method, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const transport = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (err, res) => { if (!settled) { settled = true; if (err) reject(err); else resolve(res); } };
    const req = transport.request(parsed, { method, headers: { 'user-agent': 'gatetest-staging-verifier/1.0' } }, (res) => {
      const result = { status: res.statusCode || 0, headers: res.headers || {} };
      res.resume();
      finish(null, result);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Loopback probe timed out after ${timeoutMs}ms`)));
    req.on('error', (err) => finish(err));
    req.end();
  });
}

async function verifyStagingAuthGuards(routes, baseUrlOrFetcher, opts = {}) {
  if (!Array.isArray(routes) || !routes.length) {
    return { ok: false, status: 'NOT CHECKED', checked: [], findings: [], notChecked: [], reason: 'At least one protected route is required' };
  }
  const isFetcher = typeof baseUrlOrFetcher === 'function';
  const defaultLoopbackOrigin = url.format({ protocol: 'http', hostname: '127.0.0.1' }).replace(/\/$/, '');
  const baseUrl = isFetcher ? (opts.baseUrl ? assertLoopbackBaseUrl(opts.baseUrl) : defaultLoopbackOrigin) : assertLoopbackBaseUrl(baseUrlOrFetcher);
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const checked = [];
  const findings = [];
  const notChecked = [];

  for (const spec of routes) {
    const routePath = typeof spec === 'string' ? spec : (spec && spec.path);
    const method = String((spec && typeof spec === 'object' && spec.method) || 'GET').toUpperCase();
    if (typeof routePath !== 'string' || !routePath.startsWith('/') || routePath.startsWith('//') || routePath.includes('://')) {
      notChecked.push({ path: String(routePath || ''), reason: 'Route path must be a single-slash relative path' });
      continue;
    }
    if (!ALLOWED_METHODS.has(method)) {
      notChecked.push({ path: routePath, method, reason: `Method "${method}" refused; only read-only GET/HEAD allowed` });
      continue;
    }
    const targetUrl = `${baseUrl}${routePath}`;
    assertLoopbackBaseUrl(targetUrl);
    let resp;
    try {
      resp = isFetcher ? await baseUrlOrFetcher(targetUrl, { method, redirect: 'manual' }) : await probeLoopbackHttp(targetUrl, method, timeoutMs);
    } catch (err) {
      notChecked.push({ path: routePath, method, reason: `Request failed: ${err.message}` });
      continue;
    }
    const statusCode = Number(resp && (resp.status !== undefined ? resp.status : resp.statusCode));
    const hdrs = (resp && resp.headers) || {};
    const location = typeof hdrs.get === 'function' ? (hdrs.get('location') || '') : String(hdrs.location || hdrs.Location || '');
    const isLoginRedirect = Boolean(location) && LOGIN_LOCATION_HINTS.some((h) => location.toLowerCase().includes(h));

    if (statusCode === 401 || statusCode === 403 || (statusCode >= 300 && statusCode < 400 && isLoginRedirect)) {
      checked.push({ path: routePath, method, statusCode, ...(location ? { location } : {}), outcome: 'PASSED' });
    } else if (statusCode >= 200 && statusCode < 300) {
      checked.push({ path: routePath, method, statusCode, outcome: 'BLOCKED' });
      findings.push(mkFinding('staging-auth:unauthenticated-access', 'BLOCKED', `Protected route ${method} ${routePath} returned HTTP ${statusCode} without authentication`, { path: routePath, method, statusCode }));
    } else if (statusCode >= 300 && statusCode < 400) {
      checked.push({ path: routePath, method, statusCode, location, outcome: 'ADVISORY' });
      findings.push(mkFinding('staging-auth:ambiguous-redirect', 'ADVISORY', `Protected route ${method} ${routePath} redirected (${statusCode}) to non-login target "${location}"`, { path: routePath, method, statusCode, location }));
    } else {
      notChecked.push({ path: routePath, method, statusCode, reason: `Unexpected HTTP status ${statusCode}` });
    }
  }
  const hasBlocked = findings.some((f) => f.status === 'BLOCKED');
  const status = hasBlocked ? 'BLOCKED' : (notChecked.length ? 'NOT CHECKED' : (findings.length ? 'ADVISORY' : 'PASSED'));
  return { ok: status === 'PASSED' || status === 'ADVISORY', status, baseUrl, checked, findings, notChecked };
}

function signStagingVerification(report, privateKeyPem, opts = {}) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw new TypeError('Staging verification report must be a plain object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const reportSha256 = sha256Hex(canonicalJson(report));
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: String(opts.subjectName || report.target || 'staging-verification'), digest: { sha256: reportSha256 } }],
    predicateType: STAGING_PREDICATE_TYPE,
    predicate: { schemaVersion: SCHEMA_VERSION, issuedAt: opts.issuedAt || report.issuedAt || new Date().toISOString(), status: report.status || 'NOT CHECKED', reportSha256, report },
  };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] };
}

function verifyStagingVerification(envelope, publicKeyPem) {
  const blocked = (reason) => ({ ok: false, status: 'BLOCKED', reason });
  if (!publicKeyPem) return { ok: false, status: 'NOT CHECKED', reason: 'Trusted Ed25519 public key PEM is required' };
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return blocked('DSSE envelope must be a JSON object');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return blocked(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return blocked('DSSE payload is not valid canonical base64');
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return blocked('DSSE envelope missing signatures');
  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return blocked(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return blocked(`Invalid Ed25519 public key: ${err.message}`); }
  const matching = envelope.signatures.filter((s) => s && typeof s === 'object' && safeHexEqual(s.keyid, expectedKeyId));
  if (!matching.length) return blocked(`No signature matches trusted keyId "${expectedKeyId}"`);
  const pae = dssePae(envelope.payloadType, payloadBuf);
  if (!matching.some((e) => { const b = decodeStrictBase64(e.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })) {
    return blocked('DSSE Ed25519 signature verification failed');
  }
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return blocked(`Invalid DSSE payload JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== STAGING_PREDICATE_TYPE) {
    return blocked('DSSE statement _type or predicateType mismatch');
  }
  const pred = statement.predicate;
  if (!pred || !pred.report || typeof pred.report !== 'object') return blocked('DSSE statement missing predicate report');
  const recomputed = sha256Hex(canonicalJson(pred.report));
  const subj = Array.isArray(statement.subject) ? statement.subject[0] : null;
  if (!safeHexEqual(pred.reportSha256, recomputed) || !subj || !safeHexEqual(subj.digest && subj.digest.sha256, recomputed)) {
    return blocked('DSSE report digest mismatch');
  }
  return { ok: true, status: 'PASSED', keyId: expectedKeyId, predicateType: statement.predicateType, report: pred.report, statement };
}

module.exports = {
  SCHEMA_VERSION, STAGING_PREDICATE_TYPE, buildIntegrityBaseline, verifyIntegrityBaseline,
  auditWpConfigHardening, assertLoopbackBaseUrl, verifyStagingAuthGuards,
  signStagingVerification, verifyStagingVerification,
};
