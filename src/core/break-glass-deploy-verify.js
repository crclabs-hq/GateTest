'use strict';

/**
 * Offline break-glass deploy verification and rollback planner (GT-3.9).
 * Zero git-host or network calls; enforces three-state honesty (PASSED / BLOCKED / NOT CHECKED).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const STATUS = Object.freeze({ PASSED: 'PASSED', BLOCKED: 'BLOCKED', NOT_CHECKED: 'NOT CHECKED' });
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const NODE_VERSION_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SAFE_SHELL_ARG_RE = /^[A-Za-z0-9._/@+-]+$/;
const PARENT_ESCAPE_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;
const MS_PER_DAY = 86_400_000;

function hasUnsafeChars(val) {
  return typeof val !== 'string' || val.length === 0 || val.includes('\0') || /[\r\n]/.test(val);
}

function isStrictlyInside(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function shellQuote(arg) {
  return SAFE_SHELL_ARG_RE.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

function openFileNoFollow(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') return { ok: false, status: STATUS.NOT_CHECKED, reason: 'missing_path' };
  if (hasUnsafeChars(filePath) || PARENT_ESCAPE_RE.test(filePath)) return { ok: false, status: STATUS.BLOCKED, reason: 'unsafe_path' };
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (err) {
    const code = err && err.code ? err.code : 'ERR_FS';
    const isLink = code === 'ELOOP' || code === 'EMLINK';
    return { ok: false, status: isLink ? STATUS.BLOCKED : STATUS.NOT_CHECKED, reason: isLink ? 'symlink_not_allowed' : 'unreadable_file', code };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) { fs.closeSync(fd); return { ok: false, status: STATUS.NOT_CHECKED, reason: 'not_regular_file' }; }
    return { ok: true, fd, size: stat.size };
  } catch (err) {
    fs.closeSync(fd);
    return { ok: false, status: STATUS.NOT_CHECKED, reason: 'stat_failed', code: err && err.code };
  }
}

function hashFdSha256(fd) {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  let n = 0;
  do {
    n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n > 0) hash.update(buf.subarray(0, n));
  } while (n > 0);
  return hash.digest('hex');
}

function readBoundedFd(fd, size, maxBytes) {
  if (size > maxBytes) return { ok: false, status: STATUS.BLOCKED, reason: 'manifest_too_large' };
  const chunks = [];
  const buf = Buffer.allocUnsafe(Math.min(Math.max(size, 1), HASH_CHUNK_BYTES));
  let total = 0;
  let n = 0;
  do {
    n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n > 0) {
      total += n;
      if (total > maxBytes) return { ok: false, status: STATUS.BLOCKED, reason: 'manifest_too_large' };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
  } while (n > 0);
  return { ok: true, buffer: Buffer.concat(chunks, total) };
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !SHA256_HEX_RE.test(a) || !SHA256_HEX_RE.test(b)) return false;
  const left = Buffer.from(a.toLowerCase(), 'hex');
  const right = Buffer.from(b.toLowerCase(), 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function validateManifestMetadata(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return { ok: false, invalidFields: ['manifest'] };
  const bad = [];
  if (typeof manifest.commitSha !== 'string' || !COMMIT_SHA_RE.test(manifest.commitSha)) bad.push('commitSha');
  if (typeof manifest.builtAt !== 'string' || Number.isNaN(Date.parse(manifest.builtAt))) bad.push('builtAt');
  if (typeof manifest.version !== 'string' || manifest.version.trim().length === 0) bad.push('version');
  if (typeof manifest.nodeVersion !== 'string' || !NODE_VERSION_RE.test(manifest.nodeVersion)) bad.push('nodeVersion');
  if (bad.length > 0) return { ok: false, invalidFields: bad };
  return {
    ok: true,
    metadata: { commitSha: manifest.commitSha, builtAt: manifest.builtAt, version: manifest.version.trim(), nodeVersion: manifest.nodeVersion },
  };
}

function verifyManifestSignature(manifestBytes, publicKeyPem, signatureBase64) {
  const hasKey = publicKeyPem !== undefined && publicKeyPem !== null;
  const hasSig = signatureBase64 !== undefined && signatureBase64 !== null;
  if (!hasKey && !hasSig) return { ok: true, verified: false };
  if (!hasKey || !hasSig || typeof publicKeyPem !== 'string' || typeof signatureBase64 !== 'string') {
    return { ok: false, reason: 'incomplete_signature_inputs' };
  }
  const trimmedSig = signatureBase64.trim();
  if (!trimmedSig || !publicKeyPem.trim()) return { ok: false, reason: 'incomplete_signature_inputs' };
  const sigBuf = Buffer.from(trimmedSig, 'base64');
  if (sigBuf.length !== 64) return { ok: false, reason: 'invalid_signature' };
  try {
    return crypto.verify(null, manifestBytes, publicKeyPem, sigBuf) ? { ok: true, verified: true } : { ok: false, reason: 'invalid_signature' };
  } catch (err) {
    return { ok: false, reason: 'invalid_signature', detail: err && err.message };
  }
}

function verifyBundleDigests(actualSha256, expectedSha256, manifestSha256) {
  const hasExpected = expectedSha256 !== undefined && expectedSha256 !== null && expectedSha256 !== '';
  const hasManifest = manifestSha256 !== undefined && manifestSha256 !== null && manifestSha256 !== '';
  if (!hasExpected && !hasManifest) return { status: STATUS.NOT_CHECKED, reason: 'missing_expected_sha256' };
  if (hasExpected && (typeof expectedSha256 !== 'string' || !SHA256_HEX_RE.test(expectedSha256))) return { status: STATUS.BLOCKED, reason: 'invalid_expected_sha256' };
  if (hasManifest && (typeof manifestSha256 !== 'string' || !SHA256_HEX_RE.test(manifestSha256))) return { status: STATUS.BLOCKED, reason: 'invalid_manifest_sha256' };
  if (hasExpected && !timingSafeHexEqual(actualSha256, expectedSha256)) return { status: STATUS.BLOCKED, reason: 'sha256_mismatch' };
  if (hasManifest && !timingSafeHexEqual(actualSha256, manifestSha256)) return { status: STATUS.BLOCKED, reason: 'manifest_sha256_mismatch' };
  return { status: STATUS.PASSED, reason: 'verified' };
}

function verifyOfflineDeployBundle(opts = {}) {
  const { bundlePath, manifestPath, expectedSha256, publicKeyPem, signatureBase64 } = opts || {};
  const fail = (status, reason, extra = {}) => ({
    status, reason, networkCallsRequired: 0, sha256: null, signatureVerified: false, metadata: null, ...extra,
  });

  const bOpen = openFileNoFollow(bundlePath);
  if (!bOpen.ok) return fail(bOpen.status, `bundle_${bOpen.reason}`);
  let sha256;
  try { sha256 = hashFdSha256(bOpen.fd); } finally { fs.closeSync(bOpen.fd); }

  const mOpen = openFileNoFollow(manifestPath);
  if (!mOpen.ok) return fail(mOpen.status, `manifest_${mOpen.reason}`, { sha256 });
  let mRead;
  try { mRead = readBoundedFd(mOpen.fd, mOpen.size, MAX_MANIFEST_BYTES); } finally { fs.closeSync(mOpen.fd); }
  if (!mRead.ok) return fail(mRead.status, mRead.reason, { sha256 });

  let manifest;
  try { manifest = JSON.parse(mRead.buffer.toString('utf8')); } catch (err) {
    return fail(STATUS.BLOCKED, 'invalid_manifest_json', { sha256, detail: err && err.message });
  }
  const meta = validateManifestMetadata(manifest);
  if (!meta.ok) return fail(STATUS.BLOCKED, 'invalid_manifest_metadata', { sha256, invalidFields: meta.invalidFields });

  const digest = verifyBundleDigests(sha256, expectedSha256, manifest.sha256);
  if (digest.status !== STATUS.PASSED) return fail(digest.status, digest.reason, { sha256, metadata: meta.metadata });

  const sig = verifyManifestSignature(mRead.buffer, publicKeyPem, signatureBase64);
  if (!sig.ok) return fail(STATUS.BLOCKED, sig.reason, { sha256, metadata: meta.metadata });

  return { status: STATUS.PASSED, reason: 'verified', networkCallsRequired: 0, sha256, signatureVerified: sig.verified, metadata: meta.metadata };
}

function classifyRelease(release, currentReleaseId, nowMs, maxAgeMs) {
  if (!release || typeof release !== 'object' || typeof release.id !== 'string' || release.id.trim() === '') {
    return { eligible: false, id: null, reason: 'invalid_release_record' };
  }
  if (release.id === currentReleaseId) return { eligible: false, id: release.id, reason: 'is_current_release' };
  if (release.verified !== true) return { eligible: false, id: release.id, reason: 'unverified' };
  if (release.healthPassed !== true) return { eligible: false, id: release.id, reason: 'unhealthy' };
  const builtAtMs = typeof release.builtAt === 'number'
    ? release.builtAt
    : (typeof release.builtAt === 'string' ? Date.parse(release.builtAt) : NaN);
  if (!Number.isFinite(builtAtMs)) return { eligible: false, id: release.id, reason: 'invalid_built_at' };
  if (nowMs - builtAtMs > maxAgeMs) return { eligible: false, id: release.id, reason: 'expired' };
  return { eligible: true, builtAtMs, release };
}

function selectLastKnownGoodRelease(releases, opts = {}) {
  const { currentReleaseId = null, maxAgeDays = 90, now = Date.now() } = opts || {};
  const out = (status, reason, extra = {}) => ({ status, reason, release: null, rejected: [], networkCallsRequired: 0, ...extra });
  if (!Array.isArray(releases) || releases.length === 0) return out(STATUS.NOT_CHECKED, 'no_releases_available');
  if (typeof maxAgeDays !== 'number' || !Number.isFinite(maxAgeDays) || maxAgeDays <= 0) return out(STATUS.NOT_CHECKED, 'invalid_max_age_days');
  const nowMs = now instanceof Date ? now.getTime() : (typeof now === 'number' ? now : Date.parse(String(now)));
  if (!Number.isFinite(nowMs)) return out(STATUS.NOT_CHECKED, 'invalid_now_timestamp');

  const eligible = [];
  const rejected = [];
  for (const item of releases) {
    const v = classifyRelease(item, currentReleaseId, nowMs, maxAgeDays * MS_PER_DAY);
    if (v.eligible) eligible.push(v);
    else rejected.push({ id: v.id, reason: v.reason });
  }
  eligible.sort((a, b) => (b.builtAtMs - a.builtAtMs) || b.release.id.localeCompare(a.release.id));
  if (eligible.length > 0) return out(STATUS.PASSED, 'selected', { release: eligible[0].release, rejected });
  const onlyCurrent = rejected.every((r) => r.reason === 'is_current_release');
  return out(onlyCurrent ? STATUS.NOT_CHECKED : STATUS.BLOCKED, onlyCurrent ? 'no_rollback_candidates' : 'no_eligible_release', { rejected });
}

function checkRealpathContainment(normReleases, resolvedTarget) {
  let stat;
  try { stat = fs.lstatSync(resolvedTarget); } catch (err) { return { ok: true, code: err && err.code }; }
  try {
    const realReleases = fs.realpathSync(normReleases);
    const realTarget = fs.realpathSync(resolvedTarget);
    return isStrictlyInside(realReleases, realTarget) ? { ok: true } : { ok: false, reason: 'target_escapes_releases_dir' };
  } catch (err) {
    return stat.isSymbolicLink() ? { ok: false, reason: 'symlink_not_allowed' } : { ok: true, code: err && err.code };
  }
}

function buildBreakGlassSwitchPlan(opts = {}) {
  const { targetRelease, releasesDir, currentSymlinkPath } = opts || {};
  const fail = (status, reason) => ({ status, reason, networkCallsRequired: 0, steps: [] });
  const rawTarget = typeof targetRelease === 'string'
    ? targetRelease
    : (targetRelease && typeof targetRelease === 'object' ? (targetRelease.path || targetRelease.id) : null);
  if (!rawTarget || !releasesDir || !currentSymlinkPath) return fail(STATUS.NOT_CHECKED, 'missing_switch_inputs');
  if (hasUnsafeChars(rawTarget) || hasUnsafeChars(releasesDir) || hasUnsafeChars(currentSymlinkPath)) return fail(STATUS.BLOCKED, 'unsafe_path');
  if (!path.isAbsolute(releasesDir) || !path.isAbsolute(currentSymlinkPath) || PARENT_ESCAPE_RE.test(releasesDir) || PARENT_ESCAPE_RE.test(currentSymlinkPath) || PARENT_ESCAPE_RE.test(rawTarget)) {
    return fail(STATUS.BLOCKED, 'unsafe_path');
  }
  const normReleases = path.resolve(releasesDir);
  const normCurrent = path.resolve(currentSymlinkPath);
  const targetPath = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(normReleases, rawTarget);
  if (!isStrictlyInside(normReleases, targetPath)) return fail(STATUS.BLOCKED, 'target_escapes_releases_dir');
  const realCheck = checkRealpathContainment(normReleases, targetPath);
  if (!realCheck.ok) return fail(STATUS.BLOCKED, realCheck.reason);
  if (normCurrent === targetPath || normCurrent === normReleases) return fail(STATUS.BLOCKED, 'invalid_current_symlink_path');

  const tmpSymlinkPath = `${normCurrent}.next`;
  const [qTarget, qTmp, qCurrent] = [targetPath, tmpSymlinkPath, normCurrent].map(shellQuote);
  return {
    status: STATUS.PASSED, reason: 'plan_ready', networkCallsRequired: 0,
    releasesDir: normReleases, targetPath, tmpSymlinkPath, currentSymlinkPath: normCurrent,
    steps: [
      { id: 'stage-symlink', command: `ln -sfn ${qTarget} ${qTmp}`, argv: ['ln', '-sfn', targetPath, tmpSymlinkPath] },
      { id: 'atomic-swap', command: `mv -Tf ${qTmp} ${qCurrent}`, argv: ['mv', '-Tf', tmpSymlinkPath, normCurrent] },
    ],
  };
}

module.exports = { STATUS, verifyOfflineDeployBundle, selectLastKnownGoodRelease, buildBreakGlassSwitchPlan };
