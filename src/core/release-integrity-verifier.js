'use strict';
/**
 * ADR-015 section 4 (GT-S.19): Release integrity verifier.
 * Deterministic SHA256SUMS manifest builder/parser, detached Ed25519 signature
 * verification, CycloneDX SBOM validation, and unified release bundle checks.
 */
const crypto = require('crypto');
const path = require('path');
const { readRegularFileNoFollow } = require('./safe-fs');

const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

const HEX64_RE = /^[0-9a-f]{64}$/i;
const SUM_LINE_RE = /^([0-9a-f]{64}) {2}([^\r\n]+)$/i;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const PURL_RE = /^pkg:[a-z0-9.+-]+\/.+$/i;
const WIN_DRIVE_RE = /^[A-Za-z]:/;
const SBOM_FILE_RE = /(?:^|\/)(?:bom|sbom|[^/]*cyclonedx[^/]*|[^/]*\.cdx)\.json$/i;
const PRIVATE_KEY_MARKER_RE = /PRIVATE KEY/i;
const VALID_CDX_VERSIONS = new Set(['1.4', '1.5', '1.6']);

const cmpCp = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const sha256Hex = (data) => crypto.createHash('sha256').update(Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')).digest('hex');
const issue = (code, severity, file, message) => ({ code, severity, path: file || null, message });
const overallStatus = (list) => (list.some((v) => v.severity === 'BLOCKED') ? 'BLOCKED' : (list.some((v) => v.severity === 'NOT CHECKED') ? 'NOT CHECKED' : 'PASSED'));
const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isSafeRelPath = (rel) => typeof rel === 'string' && Boolean(rel) && !rel.startsWith('/') && !WIN_DRIVE_RE.test(rel)
  && !rel.includes('\\') && !rel.includes('\0') && !rel.includes('\r') && !rel.includes('\n')
  && !rel.split('/').some((seg) => !seg || seg === '.' || seg === '..');
function safeHexEqual(a, b) {
  const ba = typeof a === 'string' ? Buffer.from(a.toLowerCase(), 'utf8') : null;
  const bb = typeof b === 'string' ? Buffer.from(b.toLowerCase(), 'utf8') : null;
  return Boolean(ba && bb && ba.length === bb.length && crypto.timingSafeEqual(ba, bb));
}
const isPrivateKeyInput = (v) => Boolean(v) && (typeof v === 'string'
  ? PRIVATE_KEY_MARKER_RE.test(v)
  : (Buffer.isBuffer(v) ? PRIVATE_KEY_MARKER_RE.test(v.toString('utf8')) : (typeof v === 'object' && v.type === 'private')));

function decodeStrictBase64(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length % 4 !== 0 || !STRICT_B64_RE.test(s)) return null;
  const buf = Buffer.from(s, 'base64');
  return buf.toString('base64') === s ? buf : null;
}

function readFileNoFollow(filePath, rootDir = null) {
  const res = readRegularFileNoFollow(filePath, MAX_ARTIFACT_BYTES, rootDir);
  if (!res.ok) return { ok: false, reason: res.reason === 'not-regular-file' ? 'not a regular file' : `${res.code || 'EIO'}: ${res.reason}` };
  return { ok: true, buf: res.buffer };
}

function hashFileSha256(filePath) {
  const res = readFileNoFollow(filePath);
  if (!res.ok) throw new Error(`Unable to hash ${filePath}: ${res.reason}`);
  return sha256Hex(res.buf);
}

function resolveActualFile(spec) {
  if (spec === null || spec === undefined) return { ok: false, reason: 'artifact content is unreadable' };
  if (Buffer.isBuffer(spec)) return { ok: true, sha256: sha256Hex(spec), raw: spec };
  if (typeof spec === 'string') { const raw = Buffer.from(spec, 'utf8'); return { ok: true, sha256: sha256Hex(raw), raw }; }
  if (typeof spec === 'object') {
    if (spec.unreadable) return { ok: false, reason: 'artifact is unreadable' };
    if (typeof spec.filePath === 'string') {
      const read = readFileNoFollow(spec.filePath, spec.rootDir === undefined ? null : spec.rootDir);
      return read.ok ? { ok: true, sha256: sha256Hex(read.buf), raw: read.buf } : { ok: false, reason: read.reason };
    }
    if (spec.content !== undefined) {
      const raw = Buffer.isBuffer(spec.content) ? spec.content : Buffer.from(String(spec.content), 'utf8');
      return { ok: true, sha256: sha256Hex(raw), raw };
    }
    if (typeof spec.sha256 === 'string' && HEX64_RE.test(spec.sha256)) return { ok: true, sha256: spec.sha256.toLowerCase(), raw: null };
  }
  return { ok: false, reason: 'unsupported artifact descriptor' };
}

function buildSha256SumsManifest(artifacts) {
  let pairs;
  if (Array.isArray(artifacts)) {
    pairs = artifacts.map((item) => {
      if (!item || typeof item !== 'object') throw new Error('Each artifact entry must be an object');
      return [item.path, item];
    });
  } else if (artifacts instanceof Map) pairs = [...artifacts.entries()];
  else if (artifacts && typeof artifacts === 'object') pairs = Object.entries(artifacts);
  else throw new Error('artifacts must be an array, Map, or plain object');
  if (!pairs.length) throw new Error('artifacts must contain at least one entry');
  const seen = new Set();
  const entries = pairs.map(([rel, spec]) => {
    if (!isSafeRelPath(rel)) throw new Error(`Unsafe artifact path: ${String(rel)}`);
    if (seen.has(rel)) throw new Error(`Duplicate artifact path: ${rel}`);
    seen.add(rel);
    const resolved = resolveActualFile(spec);
    if (!resolved.ok) throw new Error(`Artifact "${rel}" invalid: ${resolved.reason}`);
    return { path: rel, sha256: resolved.sha256 };
  }).sort((a, b) => cmpCp(a.path, b.path));
  return `${entries.map((e) => `${e.sha256}  ${e.path}`).join('\n')}\n`;
}

function parseSha256SumsManifest(manifestText) {
  const violations = [];
  const entries = [];
  if (!isNonEmptyStr(manifestText)) return { ok: false, entries, violations: [issue('manifest-empty', 'BLOCKED', null, 'SHA256SUMS manifest is empty')] };
  const lines = manifestText.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const seen = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    const m = SUM_LINE_RE.exec(line);
    if (!m) { violations.push(issue('manifest-malformed-line', 'BLOCKED', null, `Malformed SHA256SUMS line ${i + 1}`)); continue; }
    const [, digest, rel] = m;
    if (!isSafeRelPath(rel)) { violations.push(issue('manifest-unsafe-path', 'BLOCKED', rel, `Unsafe path in SHA256SUMS: ${rel}`)); continue; }
    if (seen.has(rel)) { violations.push(issue('manifest-duplicate-path', 'BLOCKED', rel, `Duplicate path in SHA256SUMS: ${rel}`)); continue; }
    seen.add(rel);
    entries.push({ path: rel, sha256: digest.toLowerCase() });
  }
  if (!entries.length && !violations.length) violations.push(issue('manifest-empty', 'BLOCKED', null, 'SHA256SUMS has no entries'));
  return { ok: violations.length === 0, entries, violations };
}

function toActualMap(actualFiles, rootDir, entries) {
  if (actualFiles instanceof Map) return actualFiles;
  if (actualFiles && typeof actualFiles === 'object') return new Map(Object.entries(actualFiles));
  if (!isNonEmptyStr(rootDir)) return null;
  const map = new Map();
  const base = path.resolve(rootDir);
  for (const e of entries) {
    const target = path.resolve(base, e.path);
    if (target !== base && target.startsWith(`${base}${path.sep}`)) map.set(e.path, { filePath: target, rootDir: base });
  }
  return map;
}

function verifyDetachedSignature(manifestText, signatureBase64, publicKeyPem, privateKey, privateKeyPem) {
  const fail = (status, code, msg) => ({ ok: false, status, violation: issue(code, status, null, msg) });
  if (privateKey !== undefined || privateKeyPem !== undefined || isPrivateKeyInput(publicKeyPem)) {
    return fail('BLOCKED', 'verifier-refuses-private-key', 'Signing private keys are refused by the verifier');
  }
  if (!isNonEmptyStr(manifestText)) return fail('NOT CHECKED', 'manifest-missing', 'SHA256SUMS manifest is missing');
  if (!publicKeyPem) return fail('NOT CHECKED', 'public-key-missing', 'Ed25519 public key is missing');
  if (!isNonEmptyStr(signatureBase64)) return fail('NOT CHECKED', 'signature-missing', 'Detached Ed25519 signature is missing');
  let pubKey;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.type !== 'public' || pubKey.asymmetricKeyType !== 'ed25519') return fail('BLOCKED', 'invalid-public-key', 'Public key must be Ed25519');
  } catch (err) { return fail('BLOCKED', 'invalid-public-key', `Invalid public key: ${err.message}`); }
  const sigBuf = decodeStrictBase64(signatureBase64);
  if (!sigBuf || sigBuf.length !== 64) return fail('BLOCKED', 'malformed-signature', 'Ed25519 signature must be valid 64-byte base64');
  if (!crypto.verify(null, Buffer.from(manifestText, 'utf8'), pubKey, sigBuf)) return fail('BLOCKED', 'invalid-signature', 'Ed25519 signature verification failed');
  return { ok: true };
}

function verifySignedSha256Sums(options = {}) {
  const { manifestText, signatureBase64, publicKeyPem, actualFiles, rootDir, privateKey, privateKeyPem } = options;
  const finish = (status, sigVerified, verifiedCount, entries, violations) => ({
    ok: status === 'PASSED', status, signatureVerified: sigVerified, verifiedCount, entries, violations,
  });
  const sig = verifyDetachedSignature(manifestText, signatureBase64, publicKeyPem, privateKey, privateKeyPem);
  if (!sig.ok) return finish(sig.status, false, 0, [], [sig.violation]);
  const parsed = parseSha256SumsManifest(manifestText);
  if (!parsed.ok) return finish('BLOCKED', true, 0, parsed.entries, parsed.violations);
  const actualMap = toActualMap(actualFiles, rootDir, parsed.entries);
  if (!actualMap) return finish('NOT CHECKED', true, 0, parsed.entries, [issue('actual-files-missing', 'NOT CHECKED', null, 'Actual artifact map or rootDir is required')]);
  const violations = [];
  const listed = new Set(parsed.entries.map((e) => e.path));
  let verifiedCount = 0;
  for (const entry of parsed.entries) {
    if (!actualMap.has(entry.path)) { violations.push(issue('missing-artifact', 'BLOCKED', entry.path, `Listed artifact missing: ${entry.path}`)); continue; }
    const actual = resolveActualFile(actualMap.get(entry.path));
    if (!actual.ok) { violations.push(issue('artifact-unreadable', 'NOT CHECKED', entry.path, `Unreadable artifact ${entry.path}: ${actual.reason}`)); continue; }
    if (!safeHexEqual(actual.sha256, entry.sha256)) { violations.push(issue('digest-mismatch', 'BLOCKED', entry.path, `SHA-256 mismatch for ${entry.path}`)); continue; }
    verifiedCount += 1;
  }
  for (const rel of actualMap.keys()) if (!listed.has(rel)) violations.push(issue('unlisted-artifact', 'BLOCKED', rel, `Unlisted artifact: ${rel}`));
  return finish(overallStatus(violations), true, verifiedCount, parsed.entries, violations);
}

function validateSbomComponent(comp, idx, seenRefs, requireHashes, violations) {
  const loc = `components[${idx}]`;
  if (!comp || typeof comp !== 'object' || Array.isArray(comp)) { violations.push(issue('sbom-invalid-component', 'BLOCKED', loc, `${loc} must be an object`)); return; }
  if (!isNonEmptyStr(comp.name)) violations.push(issue('sbom-missing-component-name', 'BLOCKED', loc, `${loc} missing name`));
  if (!isNonEmptyStr(comp.version)) violations.push(issue('sbom-missing-component-version', 'BLOCKED', loc, `${loc} missing version`));
  if (typeof comp.purl !== 'string' || !PURL_RE.test(comp.purl)) violations.push(issue('sbom-invalid-purl', 'BLOCKED', loc, `${loc} missing valid purl`));
  const ref = comp['bom-ref'];
  if (ref !== undefined) {
    if (!isNonEmptyStr(ref)) violations.push(issue('sbom-invalid-bom-ref', 'BLOCKED', loc, `${loc} bom-ref must be non-empty string`));
    else if (seenRefs.has(ref)) violations.push(issue('sbom-duplicate-bom-ref', 'BLOCKED', loc, `Duplicate bom-ref "${ref}"`));
    else seenRefs.add(ref);
  }
  const sha = (Array.isArray(comp.hashes) ? comp.hashes : []).filter((h) => h && typeof h === 'object' && String(h.alg || '').toUpperCase() === 'SHA-256');
  if (sha.some((h) => typeof h.content !== 'string' || !HEX64_RE.test(h.content))) violations.push(issue('sbom-invalid-component-hash', 'BLOCKED', loc, `${loc} has malformed SHA-256 hash`));
  else if (requireHashes && !sha.length) violations.push(issue('sbom-missing-component-hash', 'BLOCKED', loc, `${loc} missing required SHA-256 hash`));
}

function validateCycloneDxSbom(sbom, options = {}) {
  const requireHashes = options.requireHashes !== false;
  const fail = (status, code, msg) => ({ ok: false, status, componentCount: 0, violations: [issue(code, status, null, msg)] });
  if (sbom === null || sbom === undefined || sbom === '') return fail('NOT CHECKED', 'sbom-missing', 'CycloneDX SBOM is missing');
  let doc = sbom;
  if (typeof sbom === 'string' || Buffer.isBuffer(sbom)) {
    try { doc = JSON.parse(Buffer.isBuffer(sbom) ? sbom.toString('utf8') : sbom); } catch (err) { return fail('BLOCKED', 'sbom-invalid-json', `Invalid SBOM JSON: ${err.message}`); }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return fail('BLOCKED', 'sbom-invalid-object', 'SBOM must be a JSON object');
  const violations = [];
  if (doc.bomFormat !== 'CycloneDX') violations.push(issue('sbom-invalid-format', 'BLOCKED', null, 'bomFormat must be "CycloneDX"'));
  if (!VALID_CDX_VERSIONS.has(String(doc.specVersion || ''))) violations.push(issue('sbom-invalid-spec-version', 'BLOCKED', null, `Unsupported specVersion "${doc.specVersion}"`));
  const mc = doc.metadata && typeof doc.metadata === 'object' ? doc.metadata.component : null;
  if (!mc || typeof mc !== 'object' || !isNonEmptyStr(mc.name) || !isNonEmptyStr(mc.version)) violations.push(issue('sbom-invalid-metadata', 'BLOCKED', 'metadata.component', 'metadata.component requires name and version'));
  const seenRefs = new Set();
  if (mc && isNonEmptyStr(mc['bom-ref'])) seenRefs.add(mc['bom-ref']);
  if (!Array.isArray(doc.components)) violations.push(issue('sbom-invalid-components', 'BLOCKED', 'components', 'SBOM components must be an array'));
  else for (let i = 0; i < doc.components.length; i += 1) validateSbomComponent(doc.components[i], i, seenRefs, requireHashes, violations);
  const status = overallStatus(violations);
  return { ok: status === 'PASSED', status, componentCount: Array.isArray(doc.components) ? doc.components.length : 0, violations };
}

const canonicalJson = (val) => (val === null || typeof val !== 'object'
  ? JSON.stringify(val)
  : (Array.isArray(val) ? `[${val.map(canonicalJson).join(',')}]` : `{${Object.keys(val).sort(cmpCp).map((k) => `${JSON.stringify(k)}:${canonicalJson(val[k])}`).join(',')}}`));

function verifyReleaseBundle(options = {}) {
  const { manifestText, signatureBase64, publicKeyPem, sbom, sbomPath, actualFiles, rootDir, requireHashes, privateKey, privateKeyPem } = options;
  const checksums = verifySignedSha256Sums({ manifestText, signatureBase64, publicKeyPem, actualFiles, rootDir, privateKey, privateKeyPem });
  const actualMap = toActualMap(actualFiles, rootDir, checksums.entries);
  const rawSbom = typeof sbom === 'string' || Buffer.isBuffer(sbom) ? Buffer.from(sbom) : null;
  const matched = sbomPath
    ? checksums.entries.find((e) => e.path === sbomPath)
    : checksums.entries.find((e) => SBOM_FILE_RE.test(e.path) || (rawSbom && safeHexEqual(sha256Hex(rawSbom), e.sha256)));
  const fileSbom = matched && actualMap && actualMap.has(matched.path) ? resolveActualFile(actualMap.get(matched.path)) : null;
  const sbomResult = validateCycloneDxSbom(sbom !== undefined ? sbom : (fileSbom && fileSbom.ok ? fileSbom.raw : undefined), { requireHashes });
  const extra = [];
  if (checksums.entries.length > 0 && !matched) extra.push(issue('sbom-not-in-sha256sums', 'BLOCKED', sbomPath || null, 'CycloneDX SBOM file is not covered by SHA256SUMS'));
  else if (matched && sbom !== undefined && fileSbom && fileSbom.ok && fileSbom.raw) {
    if (rawSbom && !safeHexEqual(sha256Hex(rawSbom), matched.sha256)) extra.push(issue('sbom-digest-mismatch', 'BLOCKED', matched.path, 'Provided SBOM does not match SHA256SUMS digest'));
    else if (!rawSbom && sbom && typeof sbom === 'object') {
      try {
        if (canonicalJson(JSON.parse(fileSbom.raw.toString('utf8'))) !== canonicalJson(sbom)) extra.push(issue('sbom-content-mismatch', 'BLOCKED', matched.path, 'Provided SBOM differs from signed SBOM file'));
      } catch (err) { extra.push(issue('sbom-file-invalid-json', 'BLOCKED', matched.path, `Signed SBOM file is invalid JSON: ${err.message}`)); }
    }
  }
  const violations = [...checksums.violations, ...sbomResult.violations, ...extra];
  const status = overallStatus(violations);
  return { ok: status === 'PASSED', status, checksums, sbom: sbomResult, sbomPath: matched ? matched.path : (sbomPath || null), violations };
}

module.exports = {
  buildSha256SumsManifest, parseSha256SumsManifest, verifySignedSha256Sums,
  validateCycloneDxSbom, verifyReleaseBundle, hashFileSha256, sha256Hex, isSafeRelPath,
};
