'use strict';

/**
 * Sovereign Audit Evidence Bundle Packager & Offline Verifier (`sovereign-audit-bundle.js`).
 *
 * Emits a self-contained, tamper-evident, zero-egress auditor directory
 * (`report.json`, `report.md`, `report.html`, `report.sarif.json`, optional
 * `sbom.cdx.json`, optional `dossier.md` / `dossier.html`, `MANIFEST.json`,
 * and Ed25519 DSSE v1 `attestation.dsse.json`) and verifies it offline using
 * atomic `O_NOFOLLOW` + `fstatSync` I/O, SHA-256 digests, SARIF 2.1.0 schema
 * validation, and cryptographic DSSE manifest binding.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalJson } = require('./report-provenance');
const { renderReport } = require('./report-renderer');
const { validateSarif210 } = require('./sarif-validator');
const { IN_TOTO_STATEMENT_TYPE, PREDICATE_TYPE, createMergeAttestation, verifyMergeAttestation } = require('./merge-attestation');
const { readRegularFileNoFollow } = require('./safe-fs');

const BUNDLE_SCHEMA_VERSION = '1.0.0';
const MANIFEST_FILE = 'MANIFEST.json';
const ATTESTATION_FILE = 'attestation.dsse.json';
const REQUIRED_BUNDLE_FILES = Object.freeze(['report.html', 'report.json', 'report.md', 'report.sarif.json']);
const META_FILES = Object.freeze(new Set([MANIFEST_FILE, ATTESTATION_FILE]));
const MAX_BUNDLE_FILE_BYTES = 50 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const sha256Buf = (data) => crypto.createHash('sha256').update(data).digest('hex');
const comparePaths = (a, b) => (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0));
const verifyResult = (ok, verdict, filesVerified, signatureVerified, sarifValid, errors) => (
  { ok, verdict, filesVerified, signatureVerified, sarifValid, errors }
);

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function resolveContainedFile(realRoot, filename) {
  if (typeof realRoot !== 'string' || !realRoot.trim() || realRoot.includes('\0')) return null;
  if (typeof filename !== 'string' || !SAFE_FILENAME_RE.test(filename) || filename.includes('..') || path.basename(filename) !== filename) {
    return null;
  }
  const target = path.resolve(realRoot, filename);
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return target.startsWith(prefix) ? target : null;
}

function closeFdQuiet(fd) {
  try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
}

function writeAllSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) throw new Error('Short write while writing bundle artifact');
    offset += written;
  }
}

function ensureSafeOutputDir(outDir) {
  if (typeof outDir !== 'string' || !outDir.trim() || outDir.includes('\0')) {
    throw new TypeError('outDir must be a non-empty path string');
  }
  const absDir = path.resolve(outDir);
  let fd;
  try {
    fd = fs.openSync(absDir, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      fs.mkdirSync(absDir, { recursive: true, mode: 0o755 });
      fd = fs.openSync(absDir, fs.constants.O_RDONLY | O_NOFOLLOW);
    } else if (err && err.code === 'ELOOP') {
      throw new Error(`Refusing to write audit bundle through symlink directory: ${absDir}`);
    } else {
      throw err;
    }
  }
  try {
    if (!fs.fstatSync(fd).isDirectory()) throw new Error(`Audit bundle output path is not a directory: ${absDir}`);
  } finally {
    closeFdQuiet(fd);
  }
  return fs.realpathSync(absDir);
}

function writeBundleFileSafe(realOutDir, filename, content) {
  const target = resolveContainedFile(realOutDir, filename);
  if (!target) throw new Error(`Refusing unsafe or escaping bundle filename: "${filename}"`);
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW;
  let fd;
  try {
    fd = fs.openSync(target, flags, 0o644);
  } catch (err) {
    if (err && err.code === 'ELOOP') throw new Error(`Refusing to write bundle file through symlink: ${filename}`);
    throw err;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Refusing to write non-regular file: ${filename}`);
    writeAllSync(fd, buf);
  } finally {
    closeFdQuiet(fd);
  }
  return { path: filename, bytes: buf.length, sha256: sha256Buf(buf) };
}

function readRegularFileAtomic(realRoot, filename, maxBytes = MAX_BUNDLE_FILE_BYTES) {
  const target = resolveContainedFile(realRoot, filename);
  if (!target) return { ok: false, code: 'EUNSAFE', reason: `unsafe or escaping filename "${filename}"` };
  const res = readRegularFileNoFollow(target, maxBytes, realRoot);
  if (!res.ok) {
    if (res.reason === 'symlink-refused') return { ok: false, code: 'ELOOP', reason: `symlink rejected (O_NOFOLLOW): ${filename}` };
    if (res.reason === 'path-escape-refused') return { ok: false, code: 'EUNSAFE', reason: `unsafe or escaping filename "${filename}"` };
    if (res.reason === 'not-regular-file') return { ok: false, code: 'ENOTFILE', reason: `entry is not a regular file: ${filename}` };
    if (res.reason === 'file-too-large') return { ok: false, code: 'EFBIG', reason: `file exceeds ${maxBytes} byte cap: ${filename}` };
    const code = res.code || 'ERR_READ';
    return { ok: false, code, reason: `open failed (${code}): ${filename}` };
  }
  return { ok: true, buf: res.buffer, bytes: res.bytes, sha256: sha256Buf(res.buffer) };
}

function normalizeFourStateVerdict(raw) {
  const upper = String(raw || '').trim().toUpperCase();
  if (upper === 'PASSED' || upper === 'PASS') return 'PASSED';
  if (upper === 'BLOCKED' || upper === 'FAIL' || upper === 'FAILED') return 'BLOCKED';
  if (upper === 'ADVISORY' || upper === 'WARN' || upper === 'WARNING') return 'ADVISORY';
  return 'NOT CHECKED';
}

function parseJsonObjectInput(value, label) {
  let obj = value;
  if (typeof value === 'string') {
    try { obj = JSON.parse(value); } catch (err) { throw new Error(`Invalid ${label} JSON: ${err.message}`); }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new TypeError(`${label} must be a JSON object or JSON object string`);
  }
  return { obj, text: `${JSON.stringify(obj, null, 2)}\n` };
}

function prepareArtifacts(evidence, opts) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    throw new TypeError('evidence must be a non-null object');
  }
  const audience = opts.audience || 'dual';
  const { obj: reportObj } = parseJsonObjectInput(evidence.report !== undefined ? evidence.report : evidence, 'report');
  const reportJsonText = renderReport(reportObj, { format: 'json', audience });
  const verdict = normalizeFourStateVerdict(JSON.parse(reportJsonText).verdict);
  const reportMdText = typeof evidence.reportMd === 'string' ? evidence.reportMd : renderReport(reportObj, { format: 'md', audience });
  const reportHtmlText = typeof evidence.reportHtml === 'string' ? evidence.reportHtml : renderReport(reportObj, { format: 'html', audience });

  let sarifText;
  if (evidence.sarif !== undefined && evidence.sarif !== null) {
    const parsedSarif = parseJsonObjectInput(evidence.sarif, 'report.sarif.json');
    const sarifCheck = validateSarif210(parsedSarif.obj);
    if (!sarifCheck.ok) throw new Error(`Invalid SARIF 2.1.0 report: ${sarifCheck.errors.join('; ')}`);
    sarifText = parsedSarif.text;
  } else {
    sarifText = renderReport(reportObj, { format: 'sarif', audience });
    const sarifCheck = validateSarif210(JSON.parse(sarifText));
    if (!sarifCheck.ok) throw new Error(`Invalid SARIF 2.1.0 report: ${sarifCheck.errors.join('; ')}`);
  }

  const artifacts = [
    ['report.json', reportJsonText],
    ['report.md', reportMdText],
    ['report.html', reportHtmlText],
    ['report.sarif.json', sarifText],
  ];
  const sbomInput = evidence.sbom !== undefined ? evidence.sbom : opts.sbom;
  if (sbomInput !== undefined && sbomInput !== null) {
    artifacts.push(['sbom.cdx.json', parseJsonObjectInput(sbomInput, 'sbom.cdx.json').text]);
  }
  const dossierObj = evidence.dossier && typeof evidence.dossier === 'object'
    ? evidence.dossier : (opts.dossier && typeof opts.dossier === 'object' ? opts.dossier : null);
  const dossierMd = typeof evidence.dossierMd === 'string' ? evidence.dossierMd
    : (typeof evidence.dossier === 'string' ? evidence.dossier : (dossierObj && typeof dossierObj.md === 'string' ? dossierObj.md : opts.dossierMd));
  const dossierHtml = typeof evidence.dossierHtml === 'string' ? evidence.dossierHtml
    : (dossierObj && typeof dossierObj.html === 'string' ? dossierObj.html : opts.dossierHtml);
  if (typeof dossierMd === 'string') artifacts.push(['dossier.md', dossierMd]);
  if (typeof dossierHtml === 'string') artifacts.push(['dossier.html', dossierHtml]);
  return { reportObj, verdict, artifacts };
}

function buildManifestAttestationStatement(manifest, manifestSha256, reportObj, opts) {
  const disqualifying = Boolean(
    reportObj && (reportObj.reportOnly === true || reportObj.budgetLimited === true
      || reportObj.interrupted || reportObj.nothingChecked === true)
  );
  const attVerdict = manifest.verdict === 'BLOCKED' ? 'BLOCKED'
    : ((manifest.verdict === 'NOT CHECKED' || disqualifying) ? 'NOT_CHECKED' : 'PASSED');
  const subjectDigest = manifest.commitSha ? { sha256: manifestSha256, gitCommit: manifest.commitSha } : { sha256: manifestSha256 };
  return {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: MANIFEST_FILE, digest: subjectDigest }],
    predicateType: PREDICATE_TYPE,
    predicate: {
      timestamp: manifest.createdAt,
      verdict: attVerdict,
      bundle: {
        schemaVersion: manifest.schemaVersion,
        bundleId: manifest.bundleId,
        manifestFile: MANIFEST_FILE,
        manifestSha256,
        manifestDigest: manifest.manifestDigest,
        fileCount: manifest.files.length,
        bundleVerdict: manifest.verdict,
      },
      honesty: {
        reportOnly: Boolean(reportObj && reportObj.reportOnly === true),
        budgetLimited: Boolean(reportObj && reportObj.budgetLimited === true),
        interrupted: Boolean(reportObj && reportObj.interrupted),
        nothingChecked: Boolean(reportObj && reportObj.nothingChecked === true) || attVerdict === 'NOT_CHECKED',
      },
      context: {
        repo: opts.repo || null,
        commitSha: manifest.commitSha,
        branch: opts.branch || null,
        prNumber: opts.prNumber !== undefined ? opts.prNumber : null,
      },
    },
  };
}

/** Package a self-contained, tamper-evident Sovereign Audit Evidence Bundle. */
function packageAuditEvidenceBundle(outDir, evidence, opts = {}) {
  const { reportObj, verdict, artifacts } = prepareArtifacts(evidence, opts);
  if (opts.privateKeyPem) {
    const keyObj = crypto.createPrivateKey(opts.privateKeyPem);
    if (keyObj.asymmetricKeyType !== 'ed25519') {
      throw new Error(`Unsupported attestation key type "${keyObj.asymmetricKeyType}"; expected ed25519`);
    }
  }
  const realOutDir = ensureSafeOutputDir(outDir);
  const files = artifacts.map(([name, content]) => writeBundleFileSafe(realOutDir, name, content)).sort(comparePaths);
  const manifestDigest = sha256Buf(Buffer.from(canonicalJson(files), 'utf8'));
  const commitSha = (typeof opts.commitSha === 'string' && opts.commitSha.trim())
    || (typeof evidence.commitSha === 'string' && evidence.commitSha.trim()) || null;
  const createdAt = (typeof opts.createdAt === 'string' && opts.createdAt.trim()) || new Date().toISOString();
  const bundleId = (typeof opts.bundleId === 'string' && opts.bundleId.trim()) || `gt-bundle-${manifestDigest.slice(0, 16)}`;

  const manifest = { schemaVersion: BUNDLE_SCHEMA_VERSION, bundleId, createdAt, commitSha, verdict, files, manifestDigest };
  const manifestEntry = writeBundleFileSafe(realOutDir, MANIFEST_FILE, `${JSON.stringify(manifest, null, 2)}\n`);

  let attestation = null;
  if (opts.privateKeyPem) {
    const statement = buildManifestAttestationStatement(manifest, manifestEntry.sha256, reportObj, opts);
    attestation = createMergeAttestation(statement, opts.privateKeyPem);
    writeBundleFileSafe(realOutDir, ATTESTATION_FILE, `${JSON.stringify(attestation, null, 2)}\n`);
  }
  return {
    outDir: realOutDir, bundleId, verdict, manifest, manifestSha256: manifestEntry.sha256,
    attestation, signed: Boolean(attestation), files: files.map((f) => f.path),
  };
}

function validateManifestSchema(manifest, tamperErrors) {
  const fileMap = new Map();
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    tamperErrors.push('MANIFEST.json must be a JSON object');
    return fileMap;
  }
  if (manifest.schemaVersion !== BUNDLE_SCHEMA_VERSION) tamperErrors.push(`Unsupported MANIFEST.json schemaVersion "${manifest.schemaVersion}"`);
  if (typeof manifest.bundleId !== 'string' || !manifest.bundleId.trim()) tamperErrors.push('MANIFEST.json missing non-empty bundleId');
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    tamperErrors.push('MANIFEST.json missing non-empty files array');
    return fileMap;
  }
  let prevPath = null;
  for (const entry of manifest.files) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      tamperErrors.push('MANIFEST.json contains non-object file entry');
      continue;
    }
    if (!SAFE_FILENAME_RE.test(String(entry.path || '')) || String(entry.path).includes('..') || META_FILES.has(entry.path)) {
      tamperErrors.push(`MANIFEST.json contains invalid file path "${entry.path}"`);
      continue;
    }
    if (fileMap.has(entry.path)) { tamperErrors.push(`MANIFEST.json contains duplicate file entry "${entry.path}"`); continue; }
    if (prevPath !== null && entry.path < prevPath) tamperErrors.push('MANIFEST.json files table is not deterministically sorted');
    prevPath = entry.path;
    if (!Number.isInteger(entry.bytes) || entry.bytes < 0) tamperErrors.push(`MANIFEST.json invalid byte length for "${entry.path}"`);
    if (typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) tamperErrors.push(`MANIFEST.json invalid sha256 digest for "${entry.path}"`);
    fileMap.set(entry.path, entry);
  }
  for (const reqFile of REQUIRED_BUNDLE_FILES) {
    if (!fileMap.has(reqFile)) tamperErrors.push(`MANIFEST.json missing required artifact "${reqFile}"`);
  }
  const expectedDigest = sha256Buf(Buffer.from(canonicalJson(manifest.files), 'utf8'));
  if (typeof manifest.manifestDigest !== 'string' || !safeHexEqual(manifest.manifestDigest, expectedDigest)) {
    tamperErrors.push('MANIFEST.json manifestDigest does not match canonical file table');
  }
  return fileMap;
}

function verifyBundleAttestation(realBundleDir, manifest, liveManifestSha256, publicKeyPem, opts, tamperErrors, notCheckedErrors) {
  const requireSignature = opts.requireSignature !== false;
  const maxFileBytes = Number.isInteger(opts.maxFileBytes) && opts.maxFileBytes > 0 ? opts.maxFileBytes : MAX_BUNDLE_FILE_BYTES;
  const attRead = readRegularFileAtomic(realBundleDir, ATTESTATION_FILE, maxFileBytes);
  if (!attRead.ok) {
    if (attRead.code === 'ENOENT') {
      if (requireSignature) tamperErrors.push('Missing required attestation.dsse.json');
      return false;
    }
    tamperErrors.push(`Invalid attestation.dsse.json: ${attRead.reason}`);
    return false;
  }
  let envelope;
  try { envelope = JSON.parse(attRead.buf.toString('utf8')); } catch (err) {
    tamperErrors.push(`Malformed attestation.dsse.json JSON: ${err.message}`);
    return false;
  }
  if (!publicKeyPem) {
    if (requireSignature) notCheckedErrors.push('No trusted Ed25519 public key provided for attestation verification');
    return false;
  }
  const dsseRes = verifyMergeAttestation(envelope, publicKeyPem, opts.commitSha ? { commitSha: opts.commitSha } : {});
  if (!dsseRes.ok) { tamperErrors.push(`Attestation verification failed: ${dsseRes.reason}`); return false; }
  const subjects = (dsseRes.statement && Array.isArray(dsseRes.statement.subject)) ? dsseRes.statement.subject : [];
  const manifestSubject = subjects.find((s) => s && s.name === MANIFEST_FILE && s.digest && typeof s.digest.sha256 === 'string');
  if (!manifestSubject) { tamperErrors.push('Attestation subject does not bind MANIFEST.json sha256 digest'); return false; }
  if (!safeHexEqual(manifestSubject.digest.sha256, liveManifestSha256)) {
    tamperErrors.push(`Attestation MANIFEST.json SHA-256 mismatch: attested ${manifestSubject.digest.sha256}, live ${liveManifestSha256}`);
    return false;
  }
  const predBundle = dsseRes.statement && dsseRes.statement.predicate && dsseRes.statement.predicate.bundle;
  if (predBundle && typeof predBundle.manifestDigest === 'string' && !safeHexEqual(predBundle.manifestDigest, manifest.manifestDigest)) {
    tamperErrors.push('Attestation predicate manifestDigest does not match MANIFEST.json');
    return false;
  }
  return true;
}

/** Independent, zero-egress, fail-closed offline verifier for a Sovereign Audit Evidence Bundle. */
function verifyAuditEvidenceBundle(bundleDir, publicKeyPem = null, opts = {}) {
  if (typeof bundleDir !== 'string' || !bundleDir.trim() || bundleDir.includes('\0')) {
    return verifyResult(false, 'NOT CHECKED', 0, false, false, ['bundleDir must be a non-empty path string']);
  }
  const absBundleDir = path.resolve(bundleDir);
  let dirFd;
  try {
    dirFd = fs.openSync(absBundleDir, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    const code = (err && err.code) || 'ERR_OPEN';
    if (code === 'ELOOP') return verifyResult(false, 'TAMPERED', 0, false, false, [`Bundle directory is a symlink (O_NOFOLLOW rejected): ${absBundleDir}`]);
    return verifyResult(false, 'NOT CHECKED', 0, false, false, [`Bundle directory unavailable (${code}): ${absBundleDir}`]);
  }
  try {
    if (!fs.fstatSync(dirFd).isDirectory()) return verifyResult(false, 'NOT CHECKED', 0, false, false, [`Bundle path is not a directory: ${absBundleDir}`]);
  } finally {
    closeFdQuiet(dirFd);
  }

  let realBundleDir;
  let dirents;
  try {
    realBundleDir = fs.realpathSync(absBundleDir);
    dirents = fs.readdirSync(realBundleDir, { withFileTypes: true });
  } catch (err) {
    return verifyResult(false, 'NOT CHECKED', 0, false, false, [`Unable to inspect bundle directory (${(err && err.code) || 'ERR_READDIR'}): ${err.message}`]);
  }

  const tamperErrors = [];
  const notCheckedErrors = [];
  const maxFileBytes = Number.isInteger(opts.maxFileBytes) && opts.maxFileBytes > 0 ? opts.maxFileBytes : MAX_BUNDLE_FILE_BYTES;
  const manifestRead = readRegularFileAtomic(realBundleDir, MANIFEST_FILE, maxFileBytes);
  if (!manifestRead.ok) return verifyResult(false, 'TAMPERED', 0, false, false, [`Unable to read ${MANIFEST_FILE}: ${manifestRead.reason}`]);

  let manifest;
  try { manifest = JSON.parse(manifestRead.buf.toString('utf8')); } catch (err) {
    return verifyResult(false, 'TAMPERED', 0, false, false, [`Malformed ${MANIFEST_FILE} JSON: ${err.message}`]);
  }
  const manifestMap = validateManifestSchema(manifest, tamperErrors);
  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) tamperErrors.push(`Symlink entry rejected in bundle directory: ${dirent.name}`);
    else if (dirent.isDirectory()) tamperErrors.push(`Unexpected subdirectory in bundle directory: ${dirent.name}`);
    else if (!dirent.isFile()) tamperErrors.push(`Non-regular entry rejected in bundle directory: ${dirent.name}`);
    else if (!META_FILES.has(dirent.name) && !manifestMap.has(dirent.name)) tamperErrors.push(`Unexpected unmanifested file in bundle: ${dirent.name}`);
  }

  let filesVerified = 0;
  let sarifBuf = null;
  for (const [relPath, entry] of manifestMap.entries()) {
    const readRes = readRegularFileAtomic(realBundleDir, relPath, maxFileBytes);
    if (!readRes.ok) { tamperErrors.push(`Manifested file check failed for ${relPath}: ${readRes.reason}`); continue; }
    let fileOk = true;
    if (readRes.bytes !== entry.bytes) { tamperErrors.push(`Byte size mismatch for ${relPath}: expected ${entry.bytes}, got ${readRes.bytes}`); fileOk = false; }
    if (!safeHexEqual(readRes.sha256, entry.sha256)) { tamperErrors.push(`SHA-256 mismatch for ${relPath}: expected ${entry.sha256}, got ${readRes.sha256}`); fileOk = false; }
    if (fileOk) filesVerified += 1;
    if (relPath === 'report.sarif.json') sarifBuf = readRes.buf;
  }

  let sarifValid = false;
  if (sarifBuf) {
    try {
      const sarifRes = validateSarif210(JSON.parse(sarifBuf.toString('utf8')));
      if (sarifRes.ok) sarifValid = true;
      else tamperErrors.push(`Invalid SARIF 2.1.0 in report.sarif.json: ${sarifRes.errors.join('; ')}`);
    } catch (err) {
      tamperErrors.push(`Malformed JSON in report.sarif.json: ${err.message}`);
    }
  }

  const signatureVerified = verifyBundleAttestation(
    realBundleDir, manifest, manifestRead.sha256, publicKeyPem, opts, tamperErrors, notCheckedErrors,
  );
  if (tamperErrors.length > 0) return verifyResult(false, 'TAMPERED', filesVerified, signatureVerified, sarifValid, [...tamperErrors, ...notCheckedErrors]);
  if (notCheckedErrors.length > 0) return verifyResult(false, 'NOT CHECKED', filesVerified, signatureVerified, sarifValid, notCheckedErrors);
  return verifyResult(true, 'VERIFIED', filesVerified, signatureVerified, sarifValid, []);
}

module.exports = {
  BUNDLE_SCHEMA_VERSION,
  MANIFEST_FILE,
  ATTESTATION_FILE,
  packageAuditEvidenceBundle,
  verifyAuditEvidenceBundle,
};
