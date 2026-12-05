'use strict';

/**
 * Sovereign Evidence Chain & M-of-N Quorum Cryptographic Verifier.
 * Offline, zero-egress, fail-closed Ed25519 DSSE v1 + in-toto v1 verifier.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const EVIDENCE_CHAIN_SCHEMA = 'gatetest.evidence-chain-verification.v1';
const REPORT_PREDICATE_TYPE = 'https://gatetest.io/attestation/evidence-chain-verification/v1';
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_ENVELOPES = 500;
const DEFAULT_MAX_DEPTH = 12;
const ENVELOPE_SUFFIXES = Object.freeze(['.dsse.json', '.attestation.json', '.sig.json']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const toPosixRel = (rootReal, absPath) => path.relative(rootReal, absPath).split(path.sep).join('/');
const isEnvelopeFilename = (name) => ENVELOPE_SUFFIXES.some((s) => String(name || '').toLowerCase().endsWith(s));
const fail = (code, reason) => ({ ok: false, code, reason });
const envelopeFail = (verdict, code, message) => ({ verdict, ok: false, verifiedSigners: [], verifiedSubjects: [], issues: [{ code, message }] });

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function decodeStrictBase64(value) {
  if (typeof value !== 'string' || !value.length || value.length % 4 !== 0 || !STRICT_B64_RE.test(value)) return null;
  const buf = Buffer.from(value, 'base64');
  return buf.toString('base64') === value ? buf : null;
}

function parseIsoMs(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isWithinRoot(rootReal, candidate) {
  const rel = path.relative(rootReal, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Atomic, TOCTOU-free, symlink-refusing regular file reader (O_NOFOLLOW + fstatSync). */
function readRegularFileAtomic(targetPath, maxBytes = DEFAULT_MAX_FILE_BYTES) {
  let fd;
  try {
    fd = fs.openSync(targetPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return fail('symlink-disallowed', `Symlink refused at "${targetPath}"`);
    if (err && err.code === 'ENOENT') return fail('file-not-found', `File not found: "${targetPath}"`);
    return fail('file-unreadable', `Cannot open "${targetPath}": ${err.code || err.message}`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return fail('not-regular-file', `Not a regular file: "${targetPath}"`);
    if (stat.size > maxBytes) return fail('file-too-large', `File size ${stat.size} exceeds limit ${maxBytes} bytes`);
    return { ok: true, buffer: fs.readFileSync(fd), bytes: stat.size };
  } catch (err) {
    return fail('file-unreadable', `Cannot read "${targetPath}": ${err.code || err.message}`);
  } finally {
    try { fs.closeSync(fd); } catch { /* error-ok: descriptor closed during teardown */ }
  }
}

/** Validate relative path and enforce canonical root containment without symlink escapes. */
function resolveContainedPath(rootReal, rawRelPath) {
  if (typeof rawRelPath !== 'string' || !rawRelPath.trim() || rawRelPath.includes('\0')) {
    return fail('path-traversal', 'Empty or invalid path containing NUL byte');
  }
  if (path.isAbsolute(rawRelPath) || rawRelPath.startsWith('/') || rawRelPath.startsWith('\\') || WINDOWS_DRIVE_RE.test(rawRelPath)) {
    return fail('path-traversal', `Absolute path disallowed: "${rawRelPath}"`);
  }
  const segments = rawRelPath.split(/[/\\]+/);
  if (segments.some((seg) => seg === '..')) return fail('path-traversal', `Parent traversal disallowed: "${rawRelPath}"`);
  const normalizedRel = segments.filter((seg) => seg.length > 0 && seg !== '.').join('/');
  if (!normalizedRel) return fail('path-traversal', `Path resolves to root: "${rawRelPath}"`);
  const candidate = path.resolve(rootReal, normalizedRel);
  if (!isWithinRoot(rootReal, candidate)) return fail('path-traversal', `Path escapes root: "${rawRelPath}"`);

  const parentDir = path.dirname(candidate);
  let parentReal;
  try {
    parentReal = fs.realpathSync(parentDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return fail('file-not-found', `Parent missing for "${rawRelPath}"`);
    return fail('file-unreadable', `Cannot resolve parent for "${rawRelPath}": ${err.code || err.message}`);
  }
  if (!isWithinRoot(rootReal, parentReal) || parentReal !== parentDir) {
    return fail('symlink-disallowed', `Symlink directory escape detected for "${rawRelPath}"`);
  }
  return { ok: true, absPath: candidate, relPath: normalizedRel };
}

function parseSingleKeyEntry(entry, index, revokedSet) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, reason: `Trusted key[${index}] must be an object` };
  if (typeof entry.publicKeyPem !== 'string' || !entry.publicKeyPem.trim()) return { ok: false, reason: `Trusted key[${index}] missing publicKeyPem` };
  let publicKeyObj;
  let derivedKeyId;
  try {
    publicKeyObj = crypto.createPublicKey(entry.publicKeyPem);
    if (publicKeyObj.asymmetricKeyType !== 'ed25519') return { ok: false, reason: `Key[${index}] type "${publicKeyObj.asymmetricKeyType}" is not ed25519` };
    derivedKeyId = keyIdForPublicKey(publicKeyObj);
  } catch (err) {
    return { ok: false, reason: `Invalid publicKeyPem at index ${index}: ${err.message}` };
  }
  if (entry.keyId && !safeHexEqual(String(entry.keyId), derivedKeyId)) {
    return { ok: false, reason: `Key[${index}] keyId does not match SPKI fingerprint "${derivedKeyId}"` };
  }
  const notBeforeMs = entry.notBefore != null ? parseIsoMs(entry.notBefore) : null;
  if (entry.notBefore != null && notBeforeMs === null) return { ok: false, reason: `Key "${derivedKeyId}" has invalid notBefore` };
  const effectiveNotAfter = entry.notAfter != null ? entry.notAfter : (entry.status === 'retired' ? entry.retiredAt : null);
  const notAfterMs = effectiveNotAfter != null ? parseIsoMs(effectiveNotAfter) : null;
  if (effectiveNotAfter != null && notAfterMs === null) return { ok: false, reason: `Key "${derivedKeyId}" has invalid notAfter` };
  const revoked = entry.revoked === true || entry.status === 'revoked' || revokedSet.has(derivedKeyId.toLowerCase());
  return {
    ok: true,
    record: {
      keyId: derivedKeyId, publicKeyObj, label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : null,
      notBefore: entry.notBefore || null, notBeforeMs, notAfter: effectiveNotAfter || null, notAfterMs, revoked,
      revokedReason: typeof entry.revokedReason === 'string' ? entry.revokedReason : null,
    },
  };
}

/** Load and validate an Ed25519 trusted keyring with optional revocation list and clock. */
function loadKeyring(input) {
  if (!input || typeof input !== 'object') return fail('missing-keyring', 'Trusted keyring input is required');
  if (input._loaded === true && input.keysById instanceof Map) return { ok: true, keyring: input };
  const rawList = Array.isArray(input) ? input : (Array.isArray(input.trustedKeys) ? input.trustedKeys : (Array.isArray(input.keys) ? input.keys : null));
  if (!rawList || rawList.length === 0) return fail('missing-keyring', 'Trusted keyring contains zero public keys');
  const nowIso = input.nowIso != null ? String(input.nowIso) : new Date().toISOString();
  const nowMs = parseIsoMs(nowIso);
  if (nowMs === null) return fail('invalid-timestamp', `Invalid nowIso timestamp "${nowIso}"`);

  const revokedSet = new Set();
  for (const id of Array.isArray(input.revokedKeyIds) ? input.revokedKeyIds : []) {
    if (typeof id === 'string' && id.trim()) revokedSet.add(id.trim().toLowerCase());
  }
  const keysById = new Map();
  let revokedKeyCount = 0;
  for (let i = 0; i < rawList.length; i += 1) {
    const parsed = parseSingleKeyEntry(rawList[i], i, revokedSet);
    if (!parsed.ok) return fail('invalid-keyring', parsed.reason);
    const rec = parsed.record;
    if (keysById.has(rec.keyId)) return fail('duplicate-keyid', `Duplicate keyId "${rec.keyId}" in trusted keyring`);
    if (rec.revoked) revokedKeyCount += 1;
    keysById.set(rec.keyId, rec);
  }
  return { ok: true, keyring: { _loaded: true, nowIso, nowMs, keysById, revokedSet, trustedKeyCount: keysById.size, revokedKeyCount } };
}

function verifySingleSignature(entry, pae, keyring, nowMs) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, code: 'invalid-signature', keyId: null, reason: 'Signature entry is not an object', hardFail: true };
  const rawKeyId = typeof entry.keyid === 'string' ? entry.keyid.trim().toLowerCase() : '';
  if (!rawKeyId) return { ok: false, code: 'key-untrusted', keyId: null, reason: 'Signature entry missing keyid', hardFail: false };
  if (keyring.revokedSet.has(rawKeyId)) return { ok: false, code: 'key-revoked', keyId: rawKeyId, reason: `Signing key "${rawKeyId}" is revoked`, hardFail: true };
  const keyRec = keyring.keysById.get(rawKeyId);
  if (!keyRec) return { ok: false, code: 'key-untrusted', keyId: rawKeyId, reason: `Key "${rawKeyId}" is not in trusted keyring`, hardFail: false };
  if (keyRec.revoked) return { ok: false, code: 'key-revoked', keyId: rawKeyId, reason: `Signing key "${rawKeyId}" is revoked${keyRec.revokedReason ? ` (${keyRec.revokedReason})` : ''}`, hardFail: true };
  const sigBuf = decodeStrictBase64(entry.sig);
  if (!sigBuf || sigBuf.length !== 64) return { ok: false, code: 'invalid-signature', keyId: rawKeyId, reason: `Malformed Ed25519 signature for "${rawKeyId}"`, hardFail: true };
  let validCrypto = false;
  try { validCrypto = crypto.verify(null, pae, keyRec.publicKeyObj, sigBuf); } catch (err) {
    return { ok: false, code: 'invalid-signature', keyId: rawKeyId, reason: `Ed25519 verification error: ${err.message}`, hardFail: true };
  }
  if (!validCrypto) return { ok: false, code: 'invalid-signature', keyId: rawKeyId, reason: `Ed25519 signature verification failed for "${rawKeyId}"`, hardFail: true };
  if (keyRec.notBeforeMs !== null && nowMs < keyRec.notBeforeMs) return { ok: false, code: 'key-not-yet-valid', keyId: rawKeyId, reason: `Key "${rawKeyId}" not valid before ${keyRec.notBefore}`, hardFail: false };
  if (keyRec.notAfterMs !== null && nowMs > keyRec.notAfterMs) return { ok: false, code: 'key-expired', keyId: rawKeyId, reason: `Key "${rawKeyId}" expired at ${keyRec.notAfter}`, hardFail: false };
  return { ok: true, code: 'verified', keyId: rawKeyId, label: keyRec.label, reason: 'Signature verified' };
}

function verifyStatementSubjects(statement, opts) {
  const verifiedSubjects = [];
  const issues = [];
  if (!statement || typeof statement !== 'object' || statement._type !== IN_TOTO_STATEMENT_TYPE || !Array.isArray(statement.subject)) {
    return { verifiedSubjects, issues };
  }
  const maxFileBytes = opts.maxFileBytes || DEFAULT_MAX_FILE_BYTES;
  const requireAll = opts.requireAllSubjectsPresent !== false;
  const rootReal = opts.rootReal || null;

  for (const subj of statement.subject) {
    if (!subj || typeof subj !== 'object' || typeof subj.name !== 'string' || !subj.name.trim()) {
      issues.push({ code: 'invalid-subject', message: 'in-toto subject missing valid name' });
      continue;
    }
    if (!subj.digest || typeof subj.digest !== 'object' || Array.isArray(subj.digest)) {
      issues.push({ code: 'invalid-subject-digest', subject: subj.name, message: `Subject "${subj.name}" missing digest map` });
      continue;
    }
    if (subj.digest.sha256 === undefined) {
      verifiedSubjects.push({ name: subj.name, relPath: null, digestType: Object.keys(subj.digest)[0] || 'other', verifiedOnDisk: false });
      continue;
    }
    const expectedHash = String(subj.digest.sha256);
    if (!SHA256_HEX_RE.test(expectedHash)) {
      issues.push({ code: 'invalid-subject-digest', subject: subj.name, message: `Subject "${subj.name}" has invalid sha256 digest` });
      continue;
    }
    if (!rootReal) {
      verifiedSubjects.push({ name: subj.name, relPath: null, sha256: expectedHash.toLowerCase(), verifiedOnDisk: false });
      continue;
    }
    const contained = resolveContainedPath(rootReal, subj.name);
    const readRes = contained.ok ? readRegularFileAtomic(contained.absPath, maxFileBytes) : contained;
    if (!readRes.ok) {
      if (readRes.code === 'file-not-found' && !requireAll) {
        verifiedSubjects.push({ name: subj.name, relPath: contained.relPath || null, sha256: expectedHash.toLowerCase(), verifiedOnDisk: false, missingAllowed: true });
      } else {
        issues.push({ code: readRes.code === 'file-not-found' ? 'subject-missing' : readRes.code, subject: subj.name, message: readRes.reason });
      }
      continue;
    }
    const actualHash = sha256Hex(readRes.buffer);
    if (!safeHexEqual(actualHash, expectedHash)) {
      issues.push({ code: 'subject-digest-mismatch', subject: subj.name, message: `SHA-256 mismatch for "${subj.name}": expected ${expectedHash.toLowerCase()}, actual ${actualHash}` });
      continue;
    }
    verifiedSubjects.push({ name: subj.name, relPath: contained.relPath, sha256: actualHash, bytes: readRes.bytes, verifiedOnDisk: true });
  }
  return { verifiedSubjects, issues };
}

/** Verify a single parsed DSSE v1 envelope against a keyring, M-of-N quorum, and optional rootDir. */
function verifyDsseEnvelope(envelope, keyringInput, opts = {}) {
  const loaded = loadKeyring(keyringInput);
  if (!loaded.ok) return envelopeFail('NOT CHECKED', loaded.code, loaded.reason);
  const keyring = loaded.keyring;
  const nowMs = opts.nowIso ? parseIsoMs(opts.nowIso) : keyring.nowMs;
  if (nowMs === null) return envelopeFail('NOT CHECKED', 'invalid-timestamp', `Invalid nowIso "${opts.nowIso}"`);
  const quorum = opts.quorum === undefined ? 1 : opts.quorum;
  if (!Number.isInteger(quorum) || quorum < 1) return envelopeFail('NOT CHECKED', 'invalid-quorum', `Quorum must be a positive integer; got "${quorum}"`);

  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return envelopeFail('BLOCKED', 'invalid-envelope', 'DSSE envelope must be an object');
  if (typeof envelope.payloadType !== 'string' || !envelope.payloadType) return envelopeFail('BLOCKED', 'invalid-envelope', 'DSSE envelope missing payloadType');
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return envelopeFail('BLOCKED', 'invalid-payload-encoding', 'DSSE payload is not valid canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return envelopeFail('BLOCKED', 'missing-signatures', 'DSSE envelope has no signatures');

  const pae = dssePae(envelope.payloadType, payloadBuf);
  const verifiedKeyIds = new Set();
  const verifiedSigners = [];
  const issues = [];
  const softIssues = [];

  for (const sigEntry of envelope.signatures) {
    const res = verifySingleSignature(sigEntry, pae, keyring, nowMs);
    if (res.ok) {
      if (verifiedKeyIds.has(res.keyId)) softIssues.push({ code: 'duplicate-signer', keyId: res.keyId, message: `Duplicate signature from "${res.keyId}" ignored for quorum` });
      else { verifiedKeyIds.add(res.keyId); verifiedSigners.push({ keyId: res.keyId, label: res.label }); }
    } else if (res.hardFail) issues.push({ code: res.code, keyId: res.keyId, message: res.reason });
    else softIssues.push({ code: res.code, keyId: res.keyId, message: res.reason });
  }
  if (verifiedKeyIds.size < quorum) {
    issues.push(...softIssues, { code: 'quorum-not-met', message: `Quorum not met: ${verifiedKeyIds.size} of ${quorum} distinct valid signers verified` });
  }

  let payload = null;
  try { payload = JSON.parse(payloadBuf.toString('utf8')); } catch (err) {
    issues.push({ code: 'invalid-payload-json', message: `Decoded DSSE payload is not valid JSON: ${err.message}` });
  }

  let rootReal = opts.rootReal || null;
  if (!rootReal && opts.rootDir) {
    try { rootReal = fs.realpathSync(opts.rootDir); } catch (err) {
      return envelopeFail('NOT CHECKED', 'root-unreadable', `Cannot resolve rootDir "${opts.rootDir}": ${err.code || err.message}`);
    }
  }
  const subjectRes = payload
    ? verifyStatementSubjects(payload, { rootReal, requireAllSubjectsPresent: opts.requireAllSubjectsPresent, maxFileBytes: opts.maxFileBytes })
    : { verifiedSubjects: [], issues: [] };
  issues.push(...subjectRes.issues);

  const verdict = issues.length === 0 ? 'PASSED' : 'BLOCKED';
  return { verdict, ok: verdict === 'PASSED', payloadType: envelope.payloadType, payload, verifiedSigners, verifiedSubjects: subjectRes.verifiedSubjects, issues };
}

function walkEvidenceDir(rootReal, maxDepth, maxEnvelopes) {
  const regularFiles = [];
  const envelopePaths = [];
  const symlinkEntries = [];
  const queue = [{ dir: rootReal, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift();
    let entries;
    try { entries = fs.readdirSync(current.dir, { withFileTypes: true }); } catch (err) {
      return fail('dir-unreadable', `Cannot read directory "${current.dir}": ${err.code || err.message}`);
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const fullPath = path.join(current.dir, ent.name);
      const relPosix = toPosixRel(rootReal, fullPath);
      if (ent.isSymbolicLink()) { symlinkEntries.push(relPosix); continue; }
      if (ent.isDirectory()) {
        if (ent.name !== '.git' && current.depth < maxDepth) queue.push({ dir: fullPath, depth: current.depth + 1 });
        continue;
      }
      if (ent.isFile()) {
        regularFiles.push(relPosix);
        if (isEnvelopeFilename(ent.name) && envelopePaths.length < maxEnvelopes) envelopePaths.push(fullPath);
      }
    }
  }
  return { ok: true, regularFiles, envelopePaths, symlinkEntries };
}

function loadOptionalManifestEnvelopes(rootReal, maxFileBytes) {
  const readRes = readRegularFileAtomic(path.join(rootReal, 'manifest.json'), maxFileBytes);
  if (!readRes.ok) {
    return readRes.code === 'file-not-found' ? { paths: [], issues: [] } : { paths: [], issues: [{ code: readRes.code, message: `manifest.json: ${readRes.reason}` }] };
  }
  let parsed;
  try { parsed = JSON.parse(readRes.buffer.toString('utf8')); } catch (err) {
    return { paths: [], issues: [{ code: 'invalid-manifest', message: `manifest.json is not valid JSON: ${err.message}` }] };
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.envelopes)) return { paths: [], issues: [] };
  const paths = [];
  const issues = [];
  for (const item of parsed.envelopes) {
    const rawRel = typeof item === 'string' ? item : (item && typeof item.path === 'string' ? item.path : null);
    if (!rawRel) { issues.push({ code: 'invalid-manifest', message: 'manifest.json contains an invalid envelope entry' }); continue; }
    const contained = resolveContainedPath(rootReal, rawRel);
    if (!contained.ok) issues.push({ code: contained.code, message: `manifest.json envelope "${rawRel}": ${contained.reason}` });
    else paths.push(contained.absPath);
  }
  return { paths, issues };
}

function buildNotCheckedReport(nowIso, rootReal, policy, code, message) {
  return {
    schema: EVIDENCE_CHAIN_SCHEMA, verdict: 'NOT CHECKED', ok: false, verifiedAt: nowIso, rootDir: rootReal, policy,
    counts: { envelopesFound: 0, envelopesVerified: 0, envelopesBlocked: 0, subjectsVerified: 0, subjectsBlocked: 0, unattestedFiles: 0, blockingIssues: 0 },
    envelopes: [], unattestedFiles: [], issues: [{ code, message }], summary: `NOT CHECKED: ${message}`,
  };
}

function verifyEnvelopeFile(absEnvPath, rootReal, keyring, opts) {
  const inside = isWithinRoot(rootReal, absEnvPath);
  const relEnv = inside ? toPosixRel(rootReal, absEnvPath) : absEnvPath;
  const blocked = (issue) => ({ relEnv, inside, ok: false, report: { path: relEnv, verdict: 'BLOCKED', verifiedSigners: [], verifiedSubjects: [], issues: [issue] }, issues: [issue], verifiedSubjects: [] });
  const readRes = readRegularFileAtomic(absEnvPath, opts.maxFileBytes);
  if (!readRes.ok) return blocked({ code: readRes.code, envelope: relEnv, message: readRes.reason });
  let parsedEnv;
  try { parsedEnv = JSON.parse(readRes.buffer.toString('utf8')); } catch (err) {
    return blocked({ code: 'invalid-envelope-json', envelope: relEnv, message: `Envelope is not valid JSON: ${err.message}` });
  }
  const envRes = verifyDsseEnvelope(parsedEnv, keyring, { quorum: opts.quorum, rootReal, requireAllSubjectsPresent: opts.requireAllSubjectsPresent, maxFileBytes: opts.maxFileBytes, nowIso: opts.nowIso });
  return {
    relEnv, inside, ok: envRes.ok, verifiedSubjects: envRes.verifiedSubjects,
    issues: envRes.issues.map((e) => ({ ...e, envelope: relEnv })),
    report: { path: relEnv, verdict: envRes.verdict, payloadType: envRes.payloadType || null, verifiedSigners: envRes.verifiedSigners, verifiedSubjects: envRes.verifiedSubjects, issues: envRes.issues },
  };
}

/** Verify a directory or explicit list of DSSE envelopes + subject artifacts on disk. */
function verifyEvidenceDirectory(opts = {}) {
  const nowIso = opts.nowIso ? String(opts.nowIso) : new Date().toISOString();
  const quorum = opts.quorum === undefined ? 1 : opts.quorum;
  const requireAllSubjectsPresent = opts.requireAllSubjectsPresent !== false;
  const forbidUnattestedFiles = opts.forbidUnattestedFiles === true;
  const maxFileBytes = opts.maxFileBytes || DEFAULT_MAX_FILE_BYTES;
  const maxEnvelopes = opts.maxEnvelopes || DEFAULT_MAX_ENVELOPES;
  const maxDepth = opts.maxDepth !== undefined ? opts.maxDepth : DEFAULT_MAX_DEPTH;
  const basePolicy = { quorum, requireAllSubjectsPresent, forbidUnattestedFiles, trustedKeyCount: 0, revokedKeyCount: 0 };

  if (!Number.isInteger(quorum) || quorum < 1) return buildNotCheckedReport(nowIso, null, basePolicy, 'invalid-quorum', `Quorum must be a positive integer; got "${quorum}"`);
  if (parseIsoMs(nowIso) === null) return buildNotCheckedReport(nowIso, null, basePolicy, 'invalid-timestamp', `Invalid nowIso timestamp "${nowIso}"`);
  const loadedKeyring = loadKeyring(opts.keyring || { trustedKeys: opts.trustedKeys, revokedKeyIds: opts.revokedKeyIds, nowIso });
  if (!loadedKeyring.ok) return buildNotCheckedReport(nowIso, null, basePolicy, loadedKeyring.code, loadedKeyring.reason);
  const keyring = loadedKeyring.keyring;
  const policy = { ...basePolicy, trustedKeyCount: keyring.trustedKeyCount, revokedKeyCount: keyring.revokedKeyCount };

  const explicitEnvelopes = Array.isArray(opts.envelopePaths) ? opts.envelopePaths.filter((p) => typeof p === 'string' && p.trim()) : [];
  const targetDir = opts.dir ? path.resolve(opts.dir) : null;
  const rawRoot = opts.rootDir ? path.resolve(opts.rootDir) : (targetDir || (explicitEnvelopes[0] ? path.dirname(path.resolve(explicitEnvelopes[0])) : null));
  if (!rawRoot) return buildNotCheckedReport(nowIso, null, policy, 'missing-target', 'Provide dir or envelopePaths to verify');

  let rootReal;
  try { rootReal = fs.realpathSync(rawRoot); } catch (err) {
    return buildNotCheckedReport(nowIso, null, policy, 'dir-unreadable', `Evidence directory unavailable "${rawRoot}": ${err.code || err.message}`);
  }

  const issues = [];
  let walked = { ok: true, regularFiles: [], envelopePaths: [], symlinkEntries: [] };
  if (targetDir) {
    let dirReal;
    try { dirReal = fs.realpathSync(targetDir); } catch (err) {
      return buildNotCheckedReport(nowIso, rootReal, policy, 'dir-unreadable', `Directory not accessible "${targetDir}": ${err.code || err.message}`);
    }
    walked = walkEvidenceDir(dirReal, maxDepth, maxEnvelopes);
    if (!walked.ok) return buildNotCheckedReport(nowIso, rootReal, policy, walked.code, walked.reason);
    const manifestRes = loadOptionalManifestEnvelopes(dirReal, maxFileBytes);
    issues.push(...manifestRes.issues);
    for (const mPath of manifestRes.paths) {
      if (!walked.envelopePaths.includes(mPath) && walked.envelopePaths.length < maxEnvelopes) walked.envelopePaths.push(mPath);
    }
  }

  const envelopePathSet = new Set(walked.envelopePaths);
  for (const ep of explicitEnvelopes) if (envelopePathSet.size < maxEnvelopes) envelopePathSet.add(path.resolve(ep));
  const envelopeList = Array.from(envelopePathSet).sort();
  if (envelopeList.length === 0 && issues.length === 0) {
    return buildNotCheckedReport(nowIso, rootReal, policy, 'no-envelopes-found', `No DSSE envelopes found in "${rootReal}"`);
  }

  const envelopeReports = [];
  const attestedRelSet = new Set();
  const envelopeRelSet = new Set();
  let envelopesVerified = 0;
  let envelopesBlocked = 0;
  let subjectsVerified = 0;
  let subjectsBlocked = 0;

  for (const absEnvPath of envelopeList) {
    const res = verifyEnvelopeFile(absEnvPath, rootReal, keyring, { quorum, requireAllSubjectsPresent, maxFileBytes, nowIso });
    if (res.inside) envelopeRelSet.add(res.relEnv);
    for (const subj of res.verifiedSubjects) {
      if (subj.verifiedOnDisk && subj.relPath) { subjectsVerified += 1; attestedRelSet.add(subj.relPath); }
    }
    for (const eIssue of res.issues) { if (eIssue.subject) subjectsBlocked += 1; issues.push(eIssue); }
    if (res.ok) envelopesVerified += 1;
    else envelopesBlocked += 1;
    envelopeReports.push(res.report);
  }

  const unattestedFiles = [];
  if (forbidUnattestedFiles && targetDir) {
    for (const relFile of walked.regularFiles) {
      if (!envelopeRelSet.has(relFile) && !attestedRelSet.has(relFile)) {
        unattestedFiles.push(relFile);
        issues.push({ code: 'unattested-file', subject: relFile, message: `Unattested file inside sealed directory: "${relFile}"` });
      }
    }
    for (const relLink of walked.symlinkEntries) {
      unattestedFiles.push(relLink);
      issues.push({ code: 'symlink-disallowed', subject: relLink, message: `Symlink inside sealed directory is disallowed: "${relLink}"` });
    }
  }

  const verdict = issues.length === 0 && envelopesVerified >= 1 ? 'PASSED' : 'BLOCKED';
  return {
    schema: EVIDENCE_CHAIN_SCHEMA, verdict, ok: verdict === 'PASSED', verifiedAt: nowIso, rootDir: rootReal, policy,
    counts: { envelopesFound: envelopeList.length, envelopesVerified, envelopesBlocked, subjectsVerified, subjectsBlocked, unattestedFiles: unattestedFiles.length, blockingIssues: issues.length },
    envelopes: envelopeReports, unattestedFiles, issues,
    summary: verdict === 'PASSED'
      ? `PASSED: ${envelopesVerified} envelope(s) and ${subjectsVerified} subject file(s) cryptographically verified (quorum=${quorum})`
      : `BLOCKED: ${issues.length} verification issue(s) across ${envelopeList.length} envelope(s)`,
  };
}

/** Wrap and sign a verification report as an Ed25519 DSSE v1 in-toto Statement. */
function signVerificationReport(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw new TypeError('Verification report must be a JSON object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const derivedKeyId = keyIdForPublicKey(crypto.createPublicKey(privKey));
  if (keyId != null && !safeHexEqual(String(keyId), derivedKeyId)) {
    throw new Error(`Provided keyId "${keyId}" does not match signing key fingerprint "${derivedKeyId}"`);
  }
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: 'evidence-chain-verification-report.json', digest: { sha256: sha256Hex(Buffer.from(canonicalJson(report), 'utf8')) } }],
    predicateType: REPORT_PREDICATE_TYPE,
    predicate: report,
  };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: derivedKeyId, sig }] };
}

module.exports = {
  EVIDENCE_CHAIN_SCHEMA, REPORT_PREDICATE_TYPE, DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_ENVELOPES, DEFAULT_MAX_DEPTH, ENVELOPE_SUFFIXES,
  readRegularFileAtomic, loadKeyring, verifyDsseEnvelope, verifyEvidenceDirectory, verifyEvidenceChain: verifyEvidenceDirectory, signVerificationReport,
};
