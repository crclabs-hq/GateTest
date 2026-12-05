'use strict';

/** Sovereign 7-Year Regulatory Evidence-Vault Archiver & Merkle-Root Verifier (offline, zero-egress). */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDir } = require('./walk-excludes');

const VAULT_SCHEMA_VERSION = '1.0.0';
const VAULT_PREDICATE_TYPE = 'https://gatetest.io/attestation/evidence-vault/v1';
const DEFAULT_RETENTION_YEARS = 7;
const ARTIFACTS_DIR = 'artifacts'; const INDEX_FILE = 'vault-index.json'; const DSSE_FILE = 'vault-index.dsse.json';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0; const MAX_FILE_BYTES = 50 * 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/; const HEX64_RE = /^[0-9a-f]{64}$/;
const ROOT_ALLOWED = new Set([ARTIFACTS_DIR, INDEX_FILE, DSSE_FILE]);

const sha256Buf = (data) => crypto.createHash('sha256').update(data).digest();
const sha256Hex = (data) => sha256Buf(data).toString('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const exitCodeForVerdict = (v) => ((v === 'PASSED' || v === 'ADVISORY') ? 0 : (v === 'BLOCKED' ? 1 : 2));
const isContained = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
const isSafeRelPath = (rel) => typeof rel === 'string' && rel.length > 0 && !rel.includes('\0') && !rel.includes('\\')
  && !rel.startsWith('/') && rel.split('/').every((s) => s.length > 0 && s !== '.' && s !== '..');
const safeEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length > 0
  && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64'); return buf.toString('base64') === b64 ? buf : null;
};

function resolveDirNoFollow(dirPath, label, { create = false } = {}) {
  if (typeof dirPath !== 'string' || !dirPath.trim() || dirPath.includes('\0')) return { ok: false, reason: `${label} must be a valid directory path` };
  const resolved = path.resolve(dirPath.trim());
  let st = null;
  try { st = fs.lstatSync(resolved); } catch (err) {
    if (!err || err.code !== 'ENOENT') return { ok: false, reason: `${label} unreadable: ${err.code || err.message}` };
  }
  if (st) {
    if (st.isSymbolicLink()) return { ok: false, reason: `Refusing symlink ${label}: ${resolved}` };
    if (!st.isDirectory()) return { ok: false, reason: `${label} is not a directory: ${resolved}` };
  } else if (create) {
    try { fs.mkdirSync(resolved, { recursive: true }); } catch (err) { return { ok: false, reason: `Cannot create ${label}: ${err.code || err.message}` }; }
    if (fs.lstatSync(resolved).isSymbolicLink()) return { ok: false, reason: `Refusing symlink ${label}: ${resolved}` };
  } else return { ok: false, reason: `${label} does not exist: ${resolved}` };
  return { ok: true, realPath: fs.realpathSync(resolved), resolved };
}

function readRegularNoFollow(filePath, realRoot = null, maxBytes = MAX_FILE_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_FILE', reason: 'not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'TOO_LARGE', reason: `exceeds ${maxBytes} byte cap` };
    const realFile = fs.realpathSync(filePath);
    if (realRoot && !isContained(realRoot, realFile)) return { ok: false, code: 'ESCAPE', reason: 'path escapes root directory' };
    return { ok: true, buf: fs.readFileSync(fd), bytes: st.size, realPath: realFile };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, code: 'SYMLINK', reason: 'symlink refused via O_NOFOLLOW' };
    if (err && err.code === 'ENOENT') return { ok: false, code: 'ENOENT', reason: 'file not present' };
    return { ok: false, code: (err && err.code) || 'READ_ERR', reason: err ? (err.code || err.message) : 'read error' };
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } } }
}

function atomicWriteNoFollow(targetPath, realRoot, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const realParent = fs.realpathSync(path.dirname(targetPath));
  if (!isContained(realRoot, realParent)) throw new Error(`Target escapes vault root: ${targetPath}`);
  const safeTarget = path.join(realParent, path.basename(targetPath));
  try {
    const st = fs.lstatSync(safeTarget);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Refusing symlink or non-regular target: ${safeTarget}`);
  } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const tmpPath = path.join(realParent, `.gt-vault-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
    for (let w = 0; w < buf.length;) w += fs.writeSync(fd, buf, w, buf.length - w);
    fs.fsyncSync(fd); fs.closeSync(fd); fd = null; fs.renameSync(tmpPath, safeTarget);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
    fs.rmSync(tmpPath, { force: true }); throw err;
  }
  return { path: safeTarget, bytes: buf.length, sha256: sha256Hex(buf) };
}

/** Deterministic binary SHA-256 Merkle root over sorted `path:sha256` leaves. */
function computeMerkleRoot(entries) {
  if (!Array.isArray(entries) || !entries.length) return null;
  let level = [...entries].sort((a, b) => cmpStr(a.path, b.path)).map((e) => sha256Buf(Buffer.from(`${e.path}:${e.sha256}`, 'utf8')));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(sha256Buf(Buffer.concat([level[i], level[i + 1] || level[i]])));
    level = next;
  }
  return level[0].toString('hex');
}

function collectFilesNoFollow(dirReal, rootReal, relPrefix, out, notChecked, skipExcluded) {
  let entries;
  try { entries = fs.readdirSync(dirReal, { withFileTypes: true }).sort((a, b) => cmpStr(a.name, b.name)); }
  catch (err) { notChecked.push({ path: relPrefix || '.', reason: `unreadable dir: ${err.code || err.message}` }); return; }
  for (const ent of entries) {
    const full = path.join(dirReal, ent.name); const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    let st;
    try { st = fs.lstatSync(full); } catch (err) { notChecked.push({ path: rel, reason: `lstat failed: ${err.code || err.message}` }); continue; }
    if (st.isSymbolicLink()) { notChecked.push({ path: rel, reason: 'symlink refused via O_NOFOLLOW' }); continue; }
    if (st.isDirectory()) {
      if (skipExcluded && isExcludedDir(ent.name)) continue;
      const subReal = fs.realpathSync(full);
      if (!isContained(rootReal, subReal)) notChecked.push({ path: rel, reason: 'directory escapes root' });
      else collectFilesNoFollow(subReal, rootReal, rel, out, notChecked, skipExcluded);
    } else if (st.isFile()) {
      const res = readRegularNoFollow(full, rootReal);
      if (!res.ok) notChecked.push({ path: rel, reason: res.reason });
      else out.push({ path: rel, bytes: res.bytes, sha256: sha256Hex(res.buf), buf: res.buf });
    } else notChecked.push({ path: rel, reason: 'non-regular file refused' });
  }
}

function signVaultIndexDsse(indexObj, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const indexSha256 = sha256Hex(canonicalJson(indexObj));
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: INDEX_FILE, digest: { sha256: indexSha256, merkleRootSha256: indexObj.merkleRootSha256 } }],
    predicateType: VAULT_PREDICATE_TYPE,
    predicate: {
      schemaVersion: indexObj.schemaVersion, org: indexObj.org, sealedAt: indexObj.sealedAt, retentionYears: indexObj.retentionYears,
      retainUntil: indexObj.retainUntil, fileCount: indexObj.fileCount, totalBytes: indexObj.totalBytes, merkleRootSha256: indexObj.merkleRootSha256, indexSha256,
    },
  };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { keyId: keyid, envelope: { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] } };
}

function verifyVaultIndexDsse(envelope, indexObj, publicKeyPem) {
  const fail = (reason, status = 'INVALID') => ({ verified: false, present: true, status, keyId: null, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail('Invalid DSSE envelope or payloadType');
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('DSSE payload or signatures invalid');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const matching = envelope.signatures.filter((s) => s && typeof s === 'object' && safeEq(s.keyid, expectedKeyId));
  const pae = dssePae(envelope.payloadType, payloadBuf);
  if (!matching.length || !matching.some((s) => { const b = decodeStrictBase64(s.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })) {
    return fail('DSSE Ed25519 keyid or signature verification failed');
  }
  let stmt;
  try { stmt = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`DSSE payload invalid JSON: ${err.message}`); }
  const sub = stmt && stmt._type === IN_TOTO_STATEMENT_TYPE && stmt.predicateType === VAULT_PREDICATE_TYPE && Array.isArray(stmt.subject) ? stmt.subject[0] : null;
  if (!sub || sub.name !== INDEX_FILE || !sub.digest || !safeEq(sub.digest.sha256, sha256Hex(canonicalJson(indexObj)))) return fail('DSSE statement or index digest mismatch');
  if (!safeEq(sub.digest.merkleRootSha256, indexObj.merkleRootSha256) || !stmt.predicate || !safeEq(stmt.predicate.merkleRootSha256, indexObj.merkleRootSha256)) return fail('DSSE merkleRootSha256 mismatch');
  return { verified: true, present: true, status: 'VERIFIED', keyId: expectedKeyId, reason: `Ed25519 DSSE v1 verified (keyid=${expectedKeyId})` };
}

/** Seal regular audit files into an offline regulatory evidence vault with binary Merkle root & optional DSSE v1 signature. */
function sealEvidenceVault({ inDir, outDir, retentionYears = DEFAULT_RETENTION_YEARS, org, signKeyPem, now } = {}) {
  const notChecked = [];
  const failNC = (reason) => ({ ok: false, verdict: 'NOT CHECKED', exitCode: 2, reason, outDir: null, indexPath: null, dssePath: null, merkleRootSha256: null, fileCount: 0, totalBytes: 0, signed: false, keyId: null, notChecked });
  const years = Number(retentionYears);
  if (!Number.isInteger(years) || years < 1 || years > 100) return failNC('retentionYears must be an integer between 1 and 100');
  const sealedDate = now ? new Date(now) : new Date();
  if (Number.isNaN(sealedDate.getTime())) return failNC(`Invalid timestamp "${now}"`);
  const sealedAt = sealedDate.toISOString();
  const retainDate = new Date(sealedDate.getTime()); retainDate.setUTCFullYear(retainDate.getUTCFullYear() + years);
  const retainUntil = retainDate.toISOString();
  const orgName = typeof org === 'string' && org.trim() ? org.trim() : 'unspecified-org';
  const inRes = resolveDirNoFollow(inDir, 'inDir');
  if (!inRes.ok) return failNC(inRes.reason);
  const collected = [];
  collectFilesNoFollow(inRes.realPath, inRes.realPath, '', collected, notChecked, true);
  if (!collected.length) return failNC(notChecked.length ? 'All inputs refused or unreadable' : 'Input directory contains no regular audit files');
  const outRes = resolveDirNoFollow(outDir, 'outDir', { create: true });
  if (!outRes.ok) return failNC(outRes.reason);
  if (outRes.realPath === inRes.realPath || isContained(inRes.realPath, outRes.realPath)) return failNC('outDir must be distinct from and outside inDir');
  const artRes = resolveDirNoFollow(path.join(outRes.realPath, ARTIFACTS_DIR), 'artifacts', { create: true });
  if (!artRes.ok) return failNC(artRes.reason);
  collected.sort((a, b) => cmpStr(a.path, b.path));
  const files = []; let totalBytes = 0;
  for (const item of collected) {
    atomicWriteNoFollow(path.join(artRes.realPath, ...item.path.split('/')), artRes.realPath, item.buf);
    files.push({ path: item.path, bytes: item.bytes, sha256: item.sha256 }); totalBytes += item.bytes;
  }
  const merkleRootSha256 = computeMerkleRoot(files);
  const indexObj = { schemaVersion: VAULT_SCHEMA_VERSION, org: orgName, sealedAt, retentionYears: years, retainUntil, algorithm: 'SHA-256', merkleRootSha256, fileCount: files.length, totalBytes, files, notChecked };
  let dssePath = null; let keyId = null;
  if (signKeyPem) {
    let signed;
    try { signed = signVaultIndexDsse(indexObj, signKeyPem); } catch (err) { return failNC(`Signing failed: ${err.message}`); }
    keyId = signed.keyId;
    dssePath = atomicWriteNoFollow(path.join(outRes.realPath, DSSE_FILE), outRes.realPath, `${JSON.stringify(signed.envelope, null, 2)}\n`).path;
  }
  const idx = atomicWriteNoFollow(path.join(outRes.realPath, INDEX_FILE), outRes.realPath, `${JSON.stringify(indexObj, null, 2)}\n`);
  const verdict = notChecked.length ? 'NOT CHECKED' : 'PASSED';
  return {
    ok: verdict === 'PASSED', verdict, exitCode: exitCodeForVerdict(verdict),
    reason: verdict === 'PASSED' ? `Sealed ${files.length} file(s) with Merkle root ${merkleRootSha256.slice(0, 16)}...` : `Refused ${notChecked.length} symlink or unreadable input(s)`,
    outDir: outRes.realPath, indexPath: idx.path, dssePath, merkleRootSha256, fileCount: files.length,
    totalBytes, retentionYears: years, retainUntil, org: orgName, signed: Boolean(dssePath), keyId, notChecked, index: indexObj,
  };
}

/** Verify every file SHA-256, Merkle root, unexpected files, and Ed25519 DSSE signature offline. */
function verifyEvidenceVault({ vaultDir, verifyPubPem, requireSignature = false, allowUnsigned = false } = {}) {
  const findings = []; const verifiedFiles = [];
  const noSig = (status, reason, present = false) => ({ verified: false, present, status, keyId: null, reason });
  const makeRes = (verdict, reason, signature, extra = {}) => ({
    ok: verdict === 'PASSED' || verdict === 'ADVISORY', verified: verdict === 'PASSED' || verdict === 'ADVISORY',
    verdict, exitCode: exitCodeForVerdict(verdict), reason, findings, verifiedFiles, signature, ...extra,
  });
  const dirRes = resolveDirNoFollow(vaultDir, 'vaultDir');
  if (!dirRes.ok) return makeRes('NOT CHECKED', dirRes.reason, noSig('NOT CHECKED', dirRes.reason));
  const idxRes = readRegularNoFollow(path.join(dirRes.realPath, INDEX_FILE), dirRes.realPath);
  if (!idxRes.ok) {
    if (idxRes.code === 'ENOENT') return makeRes('NOT CHECKED', `${INDEX_FILE} not found`, noSig('NOT CHECKED', 'index missing'));
    findings.push({ code: 'vault-file-hash-mismatch', path: INDEX_FILE, reason: idxRes.reason }); return makeRes('BLOCKED', idxRes.reason, noSig('INVALID', idxRes.reason));
  }
  let indexObj;
  try { indexObj = JSON.parse(idxRes.buf.toString('utf8')); } catch (err) {
    findings.push({ code: 'vault-merkle-root-mismatch', path: INDEX_FILE, reason: `invalid JSON: ${err.message}` }); return makeRes('BLOCKED', err.message, noSig('INVALID', 'invalid index JSON'));
  }
  if (!indexObj || !Array.isArray(indexObj.files) || !indexObj.files.length || !HEX64_RE.test(String(indexObj.merkleRootSha256 || ''))) {
    findings.push({ code: 'vault-merkle-root-mismatch', path: INDEX_FILE, reason: 'missing valid files list or merkleRootSha256' }); return makeRes('BLOCKED', 'Malformed vault-index.json', noSig('INVALID', 'malformed index'));
  }
  const artRes = resolveDirNoFollow(path.join(dirRes.realPath, ARTIFACTS_DIR), 'artifacts');
  if (!artRes.ok) { findings.push({ code: 'vault-file-missing', path: ARTIFACTS_DIR, reason: artRes.reason }); return makeRes('BLOCKED', artRes.reason, noSig('INVALID', artRes.reason)); }
  const expectedMap = new Map();
  for (const e of indexObj.files) {
    if (!e || !isSafeRelPath(e.path) || !HEX64_RE.test(String(e.sha256 || '')) || expectedMap.has(e.path)) {
      findings.push({ code: 'vault-merkle-root-mismatch', path: String((e && e.path) || INDEX_FILE), reason: 'invalid or duplicate index entry' }); continue;
    }
    expectedMap.set(e.path, e.sha256);
    const r = readRegularNoFollow(path.join(artRes.realPath, ...e.path.split('/')), artRes.realPath);
    if (!r.ok) findings.push({ code: r.code === 'ENOENT' ? 'vault-file-missing' : 'vault-file-hash-mismatch', path: e.path, reason: r.reason });
    else if (safeEq(sha256Hex(r.buf), e.sha256)) verifiedFiles.push(e.path);
    else findings.push({ code: 'vault-file-hash-mismatch', path: e.path, reason: 'SHA-256 digest mismatch' });
  }
  const diskFiles = []; const diskRefused = [];
  collectFilesNoFollow(artRes.realPath, artRes.realPath, '', diskFiles, diskRefused, false);
  for (const ref of diskRefused) findings.push({ code: 'vault-unexpected-file', path: ref.path, reason: ref.reason });
  for (const df of diskFiles) if (!expectedMap.has(df.path)) findings.push({ code: 'vault-unexpected-file', path: df.path, reason: 'unexpected file in artifacts/' });
  for (const ent of fs.readdirSync(dirRes.realPath, { withFileTypes: true }).sort((a, b) => cmpStr(a.name, b.name))) {
    if (!ROOT_ALLOWED.has(ent.name)) findings.push({ code: 'vault-unexpected-file', path: ent.name, reason: 'unexpected entry in vault root' });
  }
  const actualRoot = computeMerkleRoot(diskFiles);
  if (!safeEq(computeMerkleRoot(indexObj.files), indexObj.merkleRootSha256) || !safeEq(actualRoot, indexObj.merkleRootSha256)) {
    findings.push({ code: 'vault-merkle-root-mismatch', path: INDEX_FILE, reason: `expected ${indexObj.merkleRootSha256}, computed ${actualRoot || 'null'}` });
  }
  const dsseRes = readRegularNoFollow(path.join(dirRes.realPath, DSSE_FILE), dirRes.realPath);
  let signature = noSig('UNSIGNED', `No ${DSSE_FILE} present`);
  if (dsseRes.ok) {
    if (!verifyPubPem) {
      signature = noSig(requireSignature ? 'INVALID' : 'NOT CHECKED', 'Public key required to verify DSSE signature', true);
      if (requireSignature) findings.push({ code: 'vault-signature-invalid', path: DSSE_FILE, reason: signature.reason });
    } else {
      try { signature = verifyVaultIndexDsse(JSON.parse(dsseRes.buf.toString('utf8')), indexObj, verifyPubPem); }
      catch (err) { signature = noSig('INVALID', `Invalid DSSE JSON: ${err.message}`, true); }
      if (!signature.verified) findings.push({ code: 'vault-signature-invalid', path: DSSE_FILE, reason: signature.reason });
    }
  } else if (dsseRes.code !== 'ENOENT') {
    signature = noSig('INVALID', `${DSSE_FILE}: ${dsseRes.reason}`, true); findings.push({ code: 'vault-signature-invalid', path: DSSE_FILE, reason: signature.reason });
  } else if (requireSignature || verifyPubPem) {
    signature = noSig('MISSING', `Required ${DSSE_FILE} signature is missing`); findings.push({ code: 'vault-signature-missing', path: DSSE_FILE, reason: signature.reason });
  }
  const meta = { fileCount: expectedMap.size, merkleRootSha256: actualRoot, expectedMerkleRootSha256: indexObj.merkleRootSha256, org: indexObj.org, retainUntil: indexObj.retainUntil };
  if (findings.length) return makeRes('BLOCKED', `Vault verification failed (${findings.map((f) => f.code).join(', ')})`, signature, meta);
  const okReason = `Verified ${verifiedFiles.length} file(s) and Merkle root (${signature.status})`;
  if (signature.verified) return makeRes('PASSED', okReason, signature, meta);
  // Rule: an unverified signature is never PASSED. Hashes match, but nothing proves who sealed the vault.
  if (allowUnsigned) return makeRes('ADVISORY', `${okReason}; signature NOT verified (--allow-unsigned)`, signature, meta);
  return makeRes('NOT CHECKED', `Hashes match but the vault signature was not verified (${signature.reason}); pass a public key, or --allow-unsigned to accept an unsigned vault as ADVISORY`, signature, meta);
}

module.exports = {
  VAULT_SCHEMA_VERSION, VAULT_PREDICATE_TYPE, DEFAULT_RETENTION_YEARS, ARTIFACTS_DIR, INDEX_FILE, DSSE_FILE,
  computeMerkleRoot, readRegularNoFollow, sealEvidenceVault, verifyEvidenceVault,
};
