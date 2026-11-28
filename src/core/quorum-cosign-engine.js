'use strict';

/** Offline Zero-Egress M-of-N Enterprise Quorum Co-Signing & Pinned Trust-Root Verification Engine (Ed25519 DSSE v1 / in-toto v1). */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const QUORUM_VERIFICATION_SCHEMA = 'https://gatetest.io/schemas/quorum-cosign-verification/v1';
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const failRes = (code, reason) => ({ ok: false, code, reason });
const closeQuiet = (fd) => { try { fs.closeSync(fd); } catch (err) { void err; } };
const isWithinRoot = (root, cand) => { const r = path.relative(root, cand); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const safeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a.toLowerCase(), 'utf8'), Buffer.from(b.toLowerCase(), 'utf8'));
const decodeStrictBase64 = (v) => { if (typeof v !== 'string' || !v.length || v.length % 4 !== 0 || !STRICT_B64_RE.test(v)) return null; const b = Buffer.from(v, 'base64'); return b.toString('base64') === v ? b : null; };
const normalizeRole = (role) => {
  if (role === undefined || role === null || role === '') return null;
  if (typeof role !== 'string' || !role.trim()) throw new TypeError('role must be a non-empty string when provided');
  return role.trim();
};

function readRegularFileAtomic(filePath, opts = {}) {
  const maxBytes = typeof opts === 'number' ? opts : (opts.maxBytes || MAX_FILE_BYTES);
  const rootDir = typeof opts === 'object' && opts ? opts.rootDir : null;
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return failRes('invalid-path', 'Empty or invalid file path');
  const abs = path.resolve(filePath);
  let lst;
  try { lst = fs.lstatSync(abs); } catch (err) {
    if (err && err.code === 'ENOENT') return failRes('file-not-found', `File not found: ${filePath}`);
    return failRes('file-unreadable', `Cannot stat ${filePath}: ${err.code || err.message}`);
  }
  if (lst.isSymbolicLink()) return failRes('symlink-refused', `Symlink refused: ${filePath}`);
  if (!lst.isFile()) return failRes('not-regular-file', `Not a regular file: ${filePath}`);
  try {
    const parentReal = fs.realpathSync(path.dirname(abs));
    if (rootDir && !isWithinRoot(fs.realpathSync(path.resolve(rootDir)), parentReal)) return failRes('symlink-refused', `Path escapes allowed root: ${filePath}`);
    if (fs.realpathSync(abs) !== path.join(parentReal, path.basename(abs))) return failRes('symlink-refused', `Symlink path mismatch refused: ${filePath}`);
  } catch (err) { return failRes('file-unreadable', `Cannot resolve realpath for ${filePath}: ${err.code || err.message}`); }
  let fd;
  try { fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return failRes('symlink-refused', `Symlink refused: ${filePath}`);
    return failRes('file-unreadable', `Cannot open ${filePath}: ${err.code || err.message}`);
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.ino !== lst.ino || fst.dev !== lst.dev) return failRes('symlink-refused', `File changed or not regular during open: ${filePath}`);
    if (fst.size > maxBytes) return failRes('file-too-large', `File exceeds ${maxBytes} bytes: ${filePath}`);
    return { ok: true, buffer: fs.readFileSync(fd), bytes: fst.size, path: abs };
  } catch (err) { return failRes('file-unreadable', `Cannot read ${filePath}: ${err.code || err.message}`); }
  finally { closeQuiet(fd); }
}

function readJsonFileAtomic(filePath, opts = {}) {
  const res = readRegularFileAtomic(filePath, opts);
  if (!res.ok) return res;
  try { return { ok: true, data: JSON.parse(res.buffer.toString('utf8')), sha256: sha256Hex(res.buffer), path: res.path }; }
  catch (err) { return failRes('invalid-json', `Invalid JSON in ${filePath}: ${err.message}`); }
}

function writeFileAtomic(outPath, text, opts = {}) {
  if (typeof outPath !== 'string' || !outPath.trim() || outPath.includes('\0')) throw new Error('Invalid output path');
  const abs = path.resolve(outPath);
  const dir = path.dirname(abs);
  fs.mkdirSync(dir, { recursive: true });
  if (opts.rootDir && !isWithinRoot(fs.realpathSync(path.resolve(opts.rootDir)), fs.realpathSync(dir))) {
    const e = new Error(`Output path escapes allowed root: ${outPath}`); e.code = 'SYMLINK_REFUSED'; throw e;
  }
  try {
    const existing = fs.lstatSync(abs);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      const e = new Error(`Refusing to write to symlink or non-regular path: ${outPath}`); e.code = 'SYMLINK_REFUSED'; throw e;
    }
  } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, abs);
    return { path: abs, sha256: sha256Hex(text) };
  } catch (err) {
    if (fd !== undefined) closeQuiet(fd);
    try { fs.rmSync(tmp, { force: true }); } catch (cleanErr) { void cleanErr; }
    throw err;
  }
}

function loadEd25519PrivateKey(signKeyPem) {
  if (!signKeyPem) throw new TypeError('Ed25519 signKeyPem is required');
  const privKey = crypto.createPrivateKey(signKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  return { privKey, keyid: keyIdForPublicKey(crypto.createPublicKey(privKey)) };
}

function signQuorumPayload({ payloadObj, signKeyPem, role = null, payloadType = DSSE_PAYLOAD_TYPE } = {}) {
  if (!payloadObj || typeof payloadObj !== 'object' || Array.isArray(payloadObj)) throw new TypeError('payloadObj must be a plain JSON object');
  if (typeof payloadType !== 'string' || !payloadType.trim()) throw new TypeError('payloadType must be a non-empty string');
  const normRole = normalizeRole(role);
  const { privKey, keyid } = loadEd25519PrivateKey(signKeyPem);
  const payloadBuf = Buffer.from(canonicalJson(payloadObj), 'utf8');
  const sig = crypto.sign(null, dssePae(payloadType, payloadBuf), privKey).toString('base64');
  return { payloadType, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig, role: normRole }] };
}

function cosignQuorumEnvelope({ envelope, signKeyPem, role = null } = {}) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw new TypeError('envelope must be a DSSE v1 envelope object');
  if (typeof envelope.payloadType !== 'string' || !envelope.payloadType.trim()) throw new TypeError('envelope.payloadType must be a non-empty string');
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) throw new TypeError('envelope.payload must be valid canonical base64');
  if (!Array.isArray(envelope.signatures)) throw new TypeError('envelope.signatures must be an array');
  const normRole = normalizeRole(role);
  const { privKey, keyid } = loadEd25519PrivateKey(signKeyPem);
  if (envelope.signatures.some((s) => s && typeof s.keyid === 'string' && safeHexEqual(s.keyid.trim(), keyid))) {
    const err = new Error(`Duplicate signer refused: custodian keyid "${keyid}" has already signed this envelope`);
    err.code = 'QUORUM_DUPLICATE_SIGNER';
    throw err;
  }
  const sig = crypto.sign(null, dssePae(envelope.payloadType, payloadBuf), privKey).toString('base64');
  return { payloadType: envelope.payloadType, payload: envelope.payload, signatures: [...envelope.signatures, { keyid, sig, role: normRole }] };
}

function indexTrustRoot(trustRoot) {
  if (!trustRoot || typeof trustRoot !== 'object' || Array.isArray(trustRoot) || !Array.isArray(trustRoot.keys) || trustRoot.keys.length === 0) {
    return failRes('invalid-trust-root', 'trustRoot must be an object with a non-empty keys[] array');
  }
  const keysById = new Map();
  for (let i = 0; i < trustRoot.keys.length; i += 1) {
    const entry = trustRoot.keys[i];
    if (!entry || typeof entry !== 'object' || typeof entry.publicKeyPem !== 'string' || !entry.publicKeyPem.trim()) {
      return failRes('invalid-trust-root', `trustRoot.keys[${i}] missing publicKeyPem`);
    }
    let pubKey; let derivedId;
    try {
      pubKey = crypto.createPublicKey(entry.publicKeyPem);
      if (pubKey.asymmetricKeyType !== 'ed25519') return failRes('invalid-trust-root', `trustRoot.keys[${i}] must be ed25519, got "${pubKey.asymmetricKeyType}"`);
      derivedId = keyIdForPublicKey(pubKey);
    } catch (err) { return failRes('invalid-trust-root', `trustRoot.keys[${i}] invalid PEM: ${err.message}`); }
    if (typeof entry.keyid === 'string' && entry.keyid.trim() && !safeHexEqual(entry.keyid.trim(), derivedId)) {
      return failRes('invalid-trust-root', `trustRoot.keys[${i}] keyid "${entry.keyid}" mismatches SPKI fingerprint "${derivedId}"`);
    }
    const normId = derivedId.toLowerCase();
    if (keysById.has(normId)) return failRes('invalid-trust-root', `Duplicate keyid "${normId}" in trustRoot.keys`);
    keysById.set(normId, { keyid: normId, role: typeof entry.role === 'string' && entry.role.trim() ? entry.role.trim() : null, pubKey, revoked: entry.revoked === true });
  }
  return { ok: true, keysById };
}

function buildVerificationReport(data) {
  const findings = data.findings || [];
  const notChecked = data.notChecked || [];
  const verdict = notChecked.length > 0 ? 'NOT CHECKED' : (findings.some((f) => f.severity === 'BLOCKED') ? 'BLOCKED' : (findings.some((f) => f.severity === 'ADVISORY') ? 'ADVISORY' : 'PASSED'));
  const core = {
    verdict, threshold: data.threshold, validSignerCount: (data.validSigners || []).length, totalSignatureCount: data.totalSignatureCount || 0,
    requiredRoles: data.requiredRoles || [], satisfiedRoles: data.satisfiedRoles || [], missingRoles: data.missingRoles || [],
    payloadType: data.payloadType || null, payloadDigestSha256: data.payloadDigestSha256 || null, validSigners: data.validSigners || [], findings, notChecked,
  };
  return {
    schema: QUORUM_VERIFICATION_SCHEMA, ok: verdict === 'PASSED' || verdict === 'ADVISORY',
    exitCode: verdict === 'NOT CHECKED' ? 2 : (verdict === 'BLOCKED' ? 1 : 0),
    ...core, verificationDigestSha256: sha256Hex(canonicalJson(core)), verifiedAt: data.verifiedAt || new Date().toISOString(),
  };
}

function verifyQuorumEnvelope({ envelope, trustRoot, threshold = 2, requiredRoles = [], verifiedAt } = {}) {
  const reqRoles = Array.isArray(requiredRoles) ? [...new Set(requiredRoles.map((r) => String(r).trim()).filter(Boolean))] : [];
  const abort = (target, reason) => buildVerificationReport({ threshold, requiredRoles: reqRoles, notChecked: [{ target, reason }], verifiedAt });
  if (!Number.isInteger(threshold) || threshold < 1) return abort('threshold', `Invalid quorum threshold "${threshold}"; expected integer >= 1`);

  let envObj = envelope;
  if (typeof envelope === 'string') { const r = readJsonFileAtomic(envelope); if (!r.ok) return abort(envelope, `${r.code}:${r.reason}`); envObj = r.data; }
  let rootObj = trustRoot;
  if (typeof trustRoot === 'string') { const r = readJsonFileAtomic(trustRoot); if (!r.ok) return abort(trustRoot, `${r.code}:${r.reason}`); rootObj = r.data; }
  const indexed = indexTrustRoot(rootObj);
  if (!indexed.ok) return abort('trustRoot', `${indexed.code}:${indexed.reason}`);
  if (!envObj || typeof envObj !== 'object' || Array.isArray(envObj) || typeof envObj.payloadType !== 'string' || !envObj.payloadType.trim() || !Array.isArray(envObj.signatures)) {
    return abort('envelope', 'invalid-envelope:expected DSSE v1 envelope with payloadType, payload, and signatures[]');
  }
  const payloadBuf = decodeStrictBase64(envObj.payload);
  if (!payloadBuf) return abort('envelope', 'invalid-envelope:payload is missing or not canonical base64');
  try {
    const parsed = JSON.parse(payloadBuf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return abort('envelope', 'invalid-payload:decoded payload must be a JSON object');
  } catch (err) { return abort('envelope', `invalid-payload:decoded payload is not valid JSON (${err.message})`); }

  const pae = dssePae(envObj.payloadType, payloadBuf);
  const findings = []; const validSigners = []; const seenKeyIds = new Set();
  const addFinding = (ruleId, severity, cwe, keyid, message) => findings.push({ ruleId, severity, cwe, keyid: keyid || null, message });

  for (let i = 0; i < envObj.signatures.length; i += 1) {
    const entry = envObj.signatures[i];
    const rawKeyId = entry && typeof entry.keyid === 'string' ? entry.keyid.trim().toLowerCase() : '';
    if (!entry || typeof entry !== 'object' || !rawKeyId) { addFinding('quorum-untrusted-key', 'BLOCKED', 'CWE-347', null, `Signature[${i}] missing keyid`); continue; }
    if (seenKeyIds.has(rawKeyId)) { addFinding('quorum-duplicate-signer', 'BLOCKED', 'CWE-345', rawKeyId, `Duplicate signer keyid "${rawKeyId}" in envelope`); continue; }
    seenKeyIds.add(rawKeyId);
    const trusted = indexed.keysById.get(rawKeyId);
    if (!trusted) { addFinding('quorum-untrusted-key', 'BLOCKED', 'CWE-347', rawKeyId, `Signer keyid "${rawKeyId}" is not in pinned trust root`); continue; }
    if (trusted.revoked) { addFinding('quorum-revoked-key-used', 'BLOCKED', 'CWE-299', rawKeyId, `Revoked custodian keyid "${rawKeyId}" used to sign envelope`); continue; }
    const sigBuf = decodeStrictBase64(entry.sig);
    let verified = false;
    if (sigBuf && sigBuf.length === 64) { try { verified = crypto.verify(null, pae, trusted.pubKey, sigBuf); } catch (err) { void err; verified = false; } }
    if (!verified) { addFinding('quorum-invalid-signature', 'BLOCKED', 'CWE-347', rawKeyId, `Ed25519 DSSE signature verification failed for keyid "${rawKeyId}"`); continue; }
    if (typeof entry.role === 'string' && entry.role.trim() && trusted.role && entry.role.trim() !== trusted.role) {
      addFinding('quorum-role-claim-mismatch', 'ADVISORY', 'CWE-285', rawKeyId, `Envelope claimed role "${entry.role.trim()}" but trust root pins "${trusted.role}"`);
    }
    validSigners.push({ keyid: trusted.keyid, role: trusted.role });
  }

  if (validSigners.length < threshold) addFinding('quorum-threshold-not-met', 'BLOCKED', 'CWE-863', null, `Quorum threshold not met: ${validSigners.length} valid distinct trusted signer(s) < required ${threshold}`);
  const heldRoles = new Set(validSigners.map((s) => s.role).filter(Boolean));
  const satisfiedRoles = reqRoles.filter((r) => heldRoles.has(r));
  const missingRoles = reqRoles.filter((r) => !heldRoles.has(r));
  for (const role of missingRoles) addFinding('quorum-required-role-missing', 'BLOCKED', 'CWE-863', null, `Required custodian role "${role}" missing among valid trusted signers`);

  return buildVerificationReport({ threshold, totalSignatureCount: envObj.signatures.length, requiredRoles: reqRoles, satisfiedRoles, missingRoles, payloadType: envObj.payloadType, payloadDigestSha256: sha256Hex(payloadBuf), validSigners, findings, verifiedAt });
}

module.exports = { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, QUORUM_VERIFICATION_SCHEMA, readRegularFileAtomic, readJsonFileAtomic, writeFileAtomic, signQuorumPayload, cosignQuorumEnvelope, verifyQuorumEnvelope };
