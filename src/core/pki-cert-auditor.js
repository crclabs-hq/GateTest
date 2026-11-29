'use strict';

/** Offline Zero-Dependency X.509 PKI Certificate Chain, mTLS Trust Store & JWKS Auditor (`node:crypto`). */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const PKI_AUDIT_PREDICATE_TYPE = 'https://gatetest.io/schemas/pki-cert-audit/v1';
const SCHEMA_VERSION = 'gatetest.pki-cert-audit.v1';
const DEFAULT_WARN_DAYS = 30;
const MS_PER_DAY = 86400000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
const AUDIT_EXT_RE = /\.(?:pem|crt|cer|jwks|json)$/i;
const PEM_EXT_RE = /\.(?:pem|crt|cer)$/i;
const ALLOWED_EC_CURVES = new Set(['prime256v1', 'secp256r1', 'P-256', 'secp384r1', 'P-384', 'secp521r1', 'P-521']);
const ALLOWED_OKP_CURVES = new Set(['Ed25519', 'Ed448', 'X25519', 'X448']);
const PRIVATE_JWK_FIELDS = Object.freeze(['d', 'p', 'q', 'dp', 'dq', 'qi']);
const PKI_RULES = Object.freeze({
  'tls-security:expired-certificate': { id: 'tls-security:expired-certificate', defaultSeverity: 'BLOCKED', shortDescription: 'X.509 certificate has expired' },
  'tls-security:not-yet-valid-certificate': { id: 'tls-security:not-yet-valid-certificate', defaultSeverity: 'BLOCKED', shortDescription: 'X.509 certificate validity window has not started yet' },
  'tls-security:expiring-soon-certificate': { id: 'tls-security:expiring-soon-certificate', defaultSeverity: 'ADVISORY', shortDescription: 'X.509 certificate expires within the configured warning window' },
  'tls-security:weak-cryptographic-key': { id: 'tls-security:weak-cryptographic-key', defaultSeverity: 'BLOCKED', shortDescription: 'Certificate or JWKS uses weak key size, disallowed curve, symmetric key, or alg:none' },
  'tls-security:broken-chain-or-host-mismatch': { id: 'tls-security:broken-chain-or-host-mismatch', defaultSeverity: 'BLOCKED', shortDescription: 'X.509 chain signature/CA constraint failed or leaf host does not match' },
  'tls-security:private-key-material-in-jwks': { id: 'tls-security:private-key-material-in-jwks', defaultSeverity: 'BLOCKED', shortDescription: 'Public JWKS contains private key parameters (d, p, q, dp, dq, qi)' },
  'tls-security:malformed-input': { id: 'tls-security:malformed-input', defaultSeverity: 'BLOCKED', shortDescription: 'Malformed PEM certificate or JWKS JSON input' },
});
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const escMd = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const exitCodeForVerdict = (v) => ((v === 'PASSED' || v === 'ADVISORY') ? 0 : (v === 'BLOCKED' ? 1 : 2));
const pushFinding = (findings, ruleId, severity, file, subject, message) => findings.push({ ruleId, severity, file, subject, message });
const safeEqualText = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length > 0 && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function readFileNoFollow(filePath, maxBytes = MAX_FILE_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'INVALID_PATH', reason: 'invalid file path' };
  const resolved = path.resolve(filePath.trim());
  let fd = null;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_FILE', reason: 'not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'TOO_LARGE', reason: `exceeds ${maxBytes} byte cap` };
    return { ok: true, buf: fs.readFileSync(fd), bytes: st.size, resolved };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, code: 'SYMLINK', reason: 'symlink refused via O_NOFOLLOW' };
    if (err && err.code === 'ENOENT') return { ok: false, code: 'ENOENT', reason: 'file not found' };
    return { ok: false, code: (err && err.code) || 'READ_ERR', reason: err ? (err.code || err.message) : 'read error' };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
  }
}

function atomicWriteNoFollow(targetPath, content) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) throw new Error('Invalid output path');
  const resolved = path.resolve(targetPath.trim());
  const parentDir = path.dirname(resolved);
  fs.mkdirSync(parentDir, { recursive: true });
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Refusing symlink or non-regular output target: ${resolved}`);
  } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const tmpPath = path.join(parentDir, `.gt-pki-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
    for (let written = 0; written < buf.length;) written += fs.writeSync(fd, buf, written, buf.length - written);
    fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
  return { path: resolved, bytes: buf.length, sha256: sha256Hex(buf) };
}

function collectDirFiles(dirPath, outFiles, notChecked) {
  if (typeof dirPath !== 'string' || !dirPath.trim() || dirPath.includes('\0')) { notChecked.push({ file: String(dirPath || ''), reason: 'invalid directory path' }); return; }
  const root = path.resolve(dirPath.trim());
  let rootSt;
  try { rootSt = fs.lstatSync(root); } catch (err) { notChecked.push({ file: root, reason: `directory unavailable: ${(err && (err.code || err.message)) || 'unknown'}` }); return; }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) { notChecked.push({ file: root, reason: rootSt.isSymbolicLink() ? 'symlink directory refused' : 'path is not a directory' }); return; }
  const walk = (cur) => {
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch (err) { notChecked.push({ file: cur, reason: `unreadable directory: ${(err && (err.code || err.message)) || 'unknown'}` }); return; }
    entries.sort((a, b) => cmpStr(a.name, b.name));
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isSymbolicLink()) { notChecked.push({ file: full, reason: 'symlink refused' }); continue; }
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && AUDIT_EXT_RE.test(ent.name)) outFiles.push({ file: full, explicit: false });
    }
  };
  walk(root);
}

function auditCertKey(cert, file, subject, findings) {
  const pub = cert.publicKey;
  const keyType = pub.asymmetricKeyType || 'unknown';
  const details = pub.asymmetricKeyDetails || {};
  if (keyType === 'rsa' || keyType === 'rsa-pss') {
    const bits = details.modulusLength || 0;
    if (bits < 2048) pushFinding(findings, 'tls-security:weak-cryptographic-key', 'BLOCKED', file, subject, `RSA key modulus ${bits} bits is below 2048-bit minimum`);
    return { keyType, keyBits: bits, namedCurve: null };
  }
  if (keyType === 'ec') {
    const curve = details.namedCurve || 'unknown';
    if (!ALLOWED_EC_CURVES.has(curve)) pushFinding(findings, 'tls-security:weak-cryptographic-key', 'BLOCKED', file, subject, `EC curve "${curve}" is not in allowed NIST curves (P-256/P-384/P-521)`);
    return { keyType, keyBits: null, namedCurve: curve };
  }
  if (keyType === 'ed25519' || keyType === 'ed448') return { keyType, keyBits: null, namedCurve: keyType };
  pushFinding(findings, 'tls-security:weak-cryptographic-key', 'BLOCKED', file, subject, `Unsupported or weak asymmetric key type "${keyType}"`);
  return { keyType, keyBits: details.modulusLength || null, namedCurve: details.namedCurve || null };
}

function auditPemText(pemText, fileLabel, opts, state) {
  const blocks = pemText.match(PEM_CERT_RE) || [];
  if (blocks.length === 0) {
    if (!pemText.trim()) state.notChecked.push({ file: fileLabel, reason: 'empty PEM file' });
    else pushFinding(state.findings, 'tls-security:malformed-input', 'BLOCKED', fileLabel, fileLabel, 'No valid PEM CERTIFICATE blocks found');
    return;
  }
  const certs = [];
  for (let i = 0; i < blocks.length; i += 1) {
    try { certs.push(new crypto.X509Certificate(blocks[i])); } catch (err) {
      pushFinding(state.findings, 'tls-security:malformed-input', 'BLOCKED', fileLabel, `cert[${i}]`, `Malformed X.509 PEM certificate: ${err.message}`);
    }
  }
  if (certs.length === 0) return;

  for (let i = 0; i < certs.length; i += 1) {
    const cert = certs[i];
    const subject = cert.subject || `cert[${i}]`;
    const validFromMs = cert.validFromDate ? cert.validFromDate.getTime() : Date.parse(cert.validFrom);
    const validToMs = cert.validToDate ? cert.validToDate.getTime() : Date.parse(cert.validTo);
    const remainingMs = validToMs - opts.nowMs;
    const daysRemaining = Math.floor(remainingMs / MS_PER_DAY);
    const keyInfo = auditCertKey(cert, fileLabel, subject, state.findings);
    if (validToMs <= opts.nowMs) pushFinding(state.findings, 'tls-security:expired-certificate', 'BLOCKED', fileLabel, subject, `Certificate expired at ${new Date(validToMs).toISOString()}`);
    else if (remainingMs < opts.warnDays * MS_PER_DAY) pushFinding(state.findings, 'tls-security:expiring-soon-certificate', opts.failOnExpiringSoon ? 'BLOCKED' : 'ADVISORY', fileLabel, subject, `Certificate expires in ${daysRemaining} day(s) (< ${opts.warnDays}-day threshold)`);
    if (validFromMs > opts.nowMs) pushFinding(state.findings, 'tls-security:not-yet-valid-certificate', 'BLOCKED', fileLabel, subject, `Certificate is not valid until ${new Date(validFromMs).toISOString()}`);
    state.certificates.push({
      file: fileLabel, index: i, subject, issuer: cert.issuer || '', serialNumber: cert.serialNumber || '', fingerprint256: sha256Hex(cert.raw),
      validFrom: new Date(validFromMs).toISOString(), validTo: new Date(validToMs).toISOString(), daysRemaining, keyType: keyInfo.keyType, keyBits: keyInfo.keyBits, namedCurve: keyInfo.namedCurve, ca: Boolean(cert.ca),
    });
  }
  for (let i = 0; i < certs.length - 1; i += 1) {
    const child = certs[i]; const issuer = certs[i + 1]; const label = child.subject || `cert[${i}]`;
    if (!issuer.ca) pushFinding(state.findings, 'tls-security:broken-chain-or-host-mismatch', 'BLOCKED', fileLabel, label, `Issuer cert[${i + 1}] lacks Basic Constraints CA=true`);
    let sigOk = false;
    try { sigOk = Boolean(child.verify(issuer.publicKey)); } catch (err) { void err; sigOk = false; }
    if (!sigOk) pushFinding(state.findings, 'tls-security:broken-chain-or-host-mismatch', 'BLOCKED', fileLabel, label, `Certificate signature at index ${i} failed verification against issuer index ${i + 1}`);
  }
  if (opts.host && !certs[0].checkHost(opts.host)) pushFinding(state.findings, 'tls-security:broken-chain-or-host-mismatch', 'BLOCKED', fileLabel, certs[0].subject || 'cert[0]', `Leaf certificate does not match host "${opts.host}"`);
}

function publicJwkProjection(jwk) {
  const pub = {};
  for (const k of ['kty', 'crv', 'n', 'e', 'x', 'y', 'kid', 'use', 'alg']) { if (jwk[k] !== undefined) pub[k] = jwk[k]; }
  return pub;
}
function auditJwksText(jsonText, fileLabel, explicit, state) {
  let parsed;
  try { parsed = JSON.parse(jsonText); } catch (err) { pushFinding(state.findings, 'tls-security:malformed-input', 'BLOCKED', fileLabel, fileLabel, `Malformed JWKS JSON: ${err.message}`); return; }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.keys)) {
    if (explicit || fileLabel.toLowerCase().endsWith('.jwks')) pushFinding(state.findings, 'tls-security:malformed-input', 'BLOCKED', fileLabel, fileLabel, 'JWKS JSON must be an object with a "keys" array');
    return;
  }
  if (parsed.keys.length === 0) { state.notChecked.push({ file: fileLabel, reason: 'JWKS contains zero keys' }); return; }
  for (let i = 0; i < parsed.keys.length; i += 1) {
    const jwk = parsed.keys[i];
    if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) { pushFinding(state.findings, 'tls-security:malformed-input', 'BLOCKED', fileLabel, `jwk[${i}]`, 'JWKS entry must be an object'); continue; }
    const kid = typeof jwk.kid === 'string' && jwk.kid ? jwk.kid : `jwk[${i}]`;
    const leaked = PRIVATE_JWK_FIELDS.filter((f) => Object.prototype.hasOwnProperty.call(jwk, f) && jwk[f] !== undefined && jwk[f] !== null && jwk[f] !== '');
    if (leaked.length > 0) pushFinding(state.findings, 'tls-security:private-key-material-in-jwks', 'BLOCKED', fileLabel, kid, `Public JWKS exposes private key field(s): ${leaked.join(', ')}`);
    if (typeof jwk.alg === 'string' && jwk.alg.trim().toLowerCase() === 'none') pushFinding(state.findings, 'tls-security:weak-cryptographic-key', 'BLOCKED', fileLabel, kid, 'JWKS entry specifies disallowed algorithm "none"');
    let modulusLength = null;
    if (jwk.kty === 'oct') pushFinding(state.findings, 'tls-security:weak-cryptographic-key', 'BLOCKED', fileLabel, kid, 'Symmetric key (kty="oct") is disallowed in a public JWKS');
    else if (jwk.kty === 'RSA') {
      try {
        modulusLength = (crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' }).asymmetricKeyDetails || {}).modulusLength || 0;
        if (modulusLength < 2048) pushFinding(state.findings, 'tls-security:weak-cryptographic-key', 'BLOCKED', fileLabel, kid, `JWKS RSA modulus ${modulusLength} bits is below 2048-bit minimum`);
      } catch (err) { pushFinding(state.findings, 'tls-security:weak-cryptographic-key', 'BLOCKED', fileLabel, kid, `Invalid RSA public JWK: ${err.message}`); }
    } else if (jwk.kty === 'EC') { if (!jwk.crv || !ALLOWED_EC_CURVES.has(jwk.crv)) pushFinding(state.findings, 'tls-security:weak-cryptographic-key', 'BLOCKED', fileLabel, kid, `JWKS EC curve "${jwk.crv || 'missing'}" is disallowed`); }
    else if (jwk.kty === 'OKP') { if (!jwk.crv || !ALLOWED_OKP_CURVES.has(jwk.crv)) pushFinding(state.findings, 'tls-security:weak-cryptographic-key', 'BLOCKED', fileLabel, kid, `JWKS OKP curve "${jwk.crv || 'missing'}" is disallowed`); }
    else pushFinding(state.findings, 'tls-security:weak-cryptographic-key', 'BLOCKED', fileLabel, kid, `Unsupported JWKS key type "${jwk.kty || 'missing'}"`);
    state.jwksKeys.push({ file: fileLabel, index: i, kid, kty: String(jwk.kty || ''), alg: jwk.alg ? String(jwk.alg) : null, crv: jwk.crv ? String(jwk.crv) : null, modulusLength, fingerprint256: sha256Hex(canonicalJson(publicJwkProjection(jwk))) });
  }
}

function auditPki(opts = {}) {
  const warnDays = opts.warnDays === undefined ? DEFAULT_WARN_DAYS : Number(opts.warnDays);
  const nowMs = opts.now === undefined ? Date.now() : (opts.now instanceof Date ? opts.now.getTime() : Date.parse(String(opts.now)));
  const state = { findings: [], certificates: [], jwksKeys: [], notChecked: [] };
  if (!Number.isFinite(warnDays) || warnDays < 0 || !Number.isFinite(nowMs)) {
    return {
      schemaVersion: SCHEMA_VERSION, verdict: 'NOT CHECKED', exitCode: 2, evaluatedAt: new Date(0).toISOString(), warnDays: DEFAULT_WARN_DAYS, host: opts.host || null,
      summary: { certificatesAudited: 0, jwksKeysAudited: 0, blockingCount: 0, advisoryCount: 0, notCheckedCount: 1 },
      certificates: [], jwksKeys: [], findings: [], notChecked: [{ file: '<options>', reason: 'Invalid --now timestamp or --warn-days threshold' }], reportSha256: null,
    };
  }
  const normOpts = { nowMs, warnDays, host: opts.host ? String(opts.host).trim() : null, failOnExpiringSoon: Boolean(opts.failOnExpiringSoon) };
  const targets = [];
  for (const f of opts.files || []) targets.push({ file: path.resolve(String(f)), explicit: true });
  for (const d of opts.dirs || []) collectDirFiles(d, targets, state.notChecked);

  const seen = new Set();
  targets.sort((a, b) => cmpStr(a.file, b.file));
  for (const item of targets) {
    if (seen.has(item.file)) continue;
    seen.add(item.file);
    const readRes = readFileNoFollow(item.file);
    if (!readRes.ok) { state.notChecked.push({ file: item.file, reason: readRes.reason }); continue; }
    const text = readRes.buf.toString('utf8');
    if (text.includes('-----BEGIN CERTIFICATE-----') || PEM_EXT_RE.test(item.file)) auditPemText(text, item.file, normOpts, state);
    else auditJwksText(text, item.file, item.explicit, state);
  }
  state.findings.sort((a, b) => cmpStr(a.file, b.file) || cmpStr(a.ruleId, b.ruleId) || cmpStr(a.subject, b.subject) || cmpStr(a.message, b.message));
  state.notChecked.sort((a, b) => cmpStr(a.file, b.file) || cmpStr(a.reason, b.reason));
  const blockingCount = state.findings.filter((f) => f.severity === 'BLOCKED').length;
  const advisoryCount = state.findings.filter((f) => f.severity === 'ADVISORY').length;
  const auditedCount = state.certificates.length + state.jwksKeys.length;
  const verdict = blockingCount > 0 ? 'BLOCKED' : ((auditedCount === 0 || state.notChecked.length > 0) ? 'NOT CHECKED' : (advisoryCount > 0 ? 'ADVISORY' : 'PASSED'));
  const core = {
    schemaVersion: SCHEMA_VERSION, verdict, exitCode: exitCodeForVerdict(verdict), evaluatedAt: new Date(nowMs).toISOString(), warnDays, host: normOpts.host,
    summary: { certificatesAudited: state.certificates.length, jwksKeysAudited: state.jwksKeys.length, blockingCount, advisoryCount, notCheckedCount: state.notChecked.length },
    certificates: state.certificates, jwksKeys: state.jwksKeys, findings: state.findings, notChecked: state.notChecked,
  };
  return { ...core, reportSha256: sha256Hex(canonicalJson(core)) };
}

function toSarif(report) {
  const rules = Object.values(PKI_RULES).map((r) => ({ id: r.id, shortDescription: { text: r.shortDescription }, defaultConfiguration: { level: r.defaultSeverity === 'BLOCKED' ? 'error' : 'warning' } }));
  const results = (report.findings || []).map((f) => ({ ruleId: f.ruleId, level: f.severity === 'BLOCKED' ? 'error' : 'warning', message: { text: `${f.subject}: ${f.message}` }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file } } }] }));
  return { $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0', runs: [{ tool: { driver: { name: 'GateTest PKI Auditor', informationUri: 'https://gatetest.io', rules } }, results }] };
}

function renderMarkdown(report) {
  const s = report.summary || {};
  const lines = [
    '# GateTest PKI & JWKS Cryptographic Posture Audit', '',
    `- **Verdict:** \`${report.verdict}\` | **Evaluated (UTC):** ${escMd(report.evaluatedAt)}`,
    `- **Report SHA-256:** \`${escMd(report.reportSha256 || 'none')}\``,
    `- **Audited:** ${s.certificatesAudited || 0} cert(s), ${s.jwksKeysAudited || 0} JWKS key(s) | **Findings:** ${s.blockingCount || 0} BLOCKED, ${s.advisoryCount || 0} ADVISORY, ${s.notCheckedCount || 0} NOT CHECKED`, '', '## Findings', '',
  ];
  if (!report.findings || report.findings.length === 0) lines.push('_No cryptographic posture findings._');
  else {
    lines.push('| Severity | Rule | Subject | File | Detail |', '| --- | --- | --- | --- | --- |');
    for (const f of report.findings) lines.push(`| \`${f.severity}\` | \`${escMd(f.ruleId)}\` | ${escMd(f.subject)} | \`${escMd(f.file)}\` | ${escMd(f.message)} |`);
  }
  if (report.notChecked && report.notChecked.length > 0) {
    lines.push('', '## Not Checked', '', ...report.notChecked.map((nc) => `- \`${escMd(nc.file)}\`: ${escMd(nc.reason)}`));
  }
  return `${lines.join('\n')}\n`;
}

function signPkiAuditReport(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object') throw new TypeError('report object is required');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const resolvedKeyId = keyId ? String(keyId) : keyIdForPublicKey(crypto.createPublicKey(privKey));
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'pki-cert-audit-report.json', digest: { sha256: sha256Hex(canonicalJson(report)) } }], predicateType: PKI_AUDIT_PREDICATE_TYPE, predicate: report };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: resolvedKeyId, sig }] };
}

function verifyPkiAuditEnvelope(envelope, publicKeyPem, opts = {}) {
  const fail = (reason, status = 'INVALID', verdict = 'BLOCKED') => ({ ok: false, status, verdict, exitCode: exitCodeForVerdict(verdict), keyId: null, reason });
  if (!publicKeyPem) return fail('Trusted Ed25519 public key PEM is required', 'NOT_CHECKED', 'NOT CHECKED');
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('Envelope must be a DSSE JSON object');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is not canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope missing signatures');

  let pubKey; let derivedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`);
    derivedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid Ed25519 public key PEM: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  let matchedKeyId = null;
  for (const entry of envelope.signatures) {
    if (!entry || typeof entry !== 'object') continue;
    if (opts.expectedKeyId && !safeEqualText(entry.keyid, opts.expectedKeyId)) continue;
    if (!opts.expectedKeyId && typeof entry.keyid === 'string' && /^[0-9a-f]{64}$/.test(entry.keyid) && !safeEqualText(entry.keyid, derivedKeyId)) continue;
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pubKey, sigBuf)) { matchedKeyId = entry.keyid || derivedKeyId; break; } } catch (err) { return fail(`Ed25519 verification error: ${err.message}`); }
  }
  if (!matchedKeyId) return fail('DSSE Ed25519 signature verification failed');

  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Decoded DSSE payload is not valid JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PKI_AUDIT_PREDICATE_TYPE) return fail('Invalid in-toto statement type or predicateType');
  const subDigest = statement.subject && statement.subject[0] && statement.subject[0].digest && statement.subject[0].digest.sha256;
  if (!safeEqualText(subDigest, sha256Hex(canonicalJson(statement.predicate)))) return fail('Subject SHA-256 digest does not match predicate');
  const report = statement.predicate;
  return { ok: true, status: 'VERIFIED', verdict: report.verdict, exitCode: 0, keyId: matchedKeyId, statement, report, reason: `Verified Ed25519 DSSE envelope (keyid=${matchedKeyId}, verdict=${report.verdict})` };
}

module.exports = { PKI_AUDIT_PREDICATE_TYPE, PKI_RULES, SCHEMA_VERSION, DEFAULT_WARN_DAYS, auditPki, toSarif, renderMarkdown, signPkiAuditReport, verifyPkiAuditEnvelope, readFileNoFollow, atomicWriteNoFollow, exitCodeForVerdict };
