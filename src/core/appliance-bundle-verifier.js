'use strict';
/**
 * Offline Air-Gap Sovereign Appliance Receiving-Enclave Bundle Verifier.
 * Verifies real bundles from scripts/package-sovereign-appliance.mjs (and compatible
 * manifests) with O_NOFOLLOW + realpath containment, anti-smuggling tree checks,
 * Ed25519 DSSE v1 verification, zero-egress enforcement, and signed intake receipts.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const APPLIANCE_PREDICATE_TYPE = 'https://gatetest.io/attestations/airgap-appliance-release/v1';
const INTAKE_RECEIPT_PREDICATE_TYPE = 'https://gatetest.io/attestations/airgap-appliance-intake/v1';
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const HEX64_RE = /^[0-9a-f]{64}$/i;
const SUM_LINE_RE = /^([0-9a-f]{64}) {2}(.+)$/;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const PACK_JSON_RE = /^packs\/([^/]+)\/pack\.json$/;
const RULES = Object.freeze({
  'appliance-manifest-missing-or-corrupt': { cwe: 'CWE-345', text: 'Appliance manifest is missing, symlinked, unreadable, or structurally invalid.' },
  'appliance-file-hash-mismatch': { cwe: 'CWE-354', text: 'Manifest-listed file is missing, symlinked, escapes bundle root, or fails SHA-256 verification.' },
  'appliance-smuggled-unlisted-file': { cwe: 'CWE-494', text: 'Unlisted or non-regular file exists inside the air-gap bundle outside manifest inventory.' },
  'appliance-dsse-signature-invalid': { cwe: 'CWE-347', text: 'Ed25519 DSSE envelope signature or manifest SHA-256 binding verification failed.' },
  'appliance-signature-unverified': { cwe: 'CWE-347', text: 'Bundle signature was not verified (no public key, or no signature present); integrity is hash-only.' },
  'appliance-zero-egress-violation': { cwe: 'CWE-913', text: 'Bundle manifest or bundled pack fails to declare zeroEgress: true.' },
});

const cmpCp = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const toPosix = (root, full) => path.relative(root, full).split(path.sep).join('/');
const addFinding = (out, ruleId, severity, file, message) => out.push({ ruleId, severity, cwe: RULES[ruleId].cwe, file, message });
const isContained = (rootReal, targetReal) => targetReal === rootReal || targetReal.startsWith(rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`);
const isSafeRelPosix = (rel, ctrl) => typeof rel === 'string' && Boolean(rel) && !rel.startsWith('/') && !rel.includes('\\') && !rel.includes('\0') && !(ctrl && ctrl.has(rel)) && !rel.split('/').some((s) => !s || s === '.' || s === '..');
const emptySig = (present, status, keyId = null, predicateType = null) => ({ present, verified: false, bindingVerified: false, status, keyId, predicateType });

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8'); const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function atomicWriteFile(outPath, content) {
  const resolved = path.resolve(outPath); const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.gt-app-tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    for (let off = 0; off < data.length;) off += fs.writeSync(fd, data, off, data.length - off);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* error-ok: temp file may already be gone */ }
    throw err;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  fs.renameSync(tmp, resolved);
}

function readFileStrict(filePath, rootReal) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not a regular file' };
    if (rootReal) {
      const real = fs.realpathSync(filePath);
      if (!isContained(rootReal, real) || real !== filePath) return { ok: false, reason: 'symlink traversal or root escape refused' };
    }
    return { ok: true, buf: fs.readFileSync(fd), bytes: st.size };
  } catch (err) {
    const code = (err && err.code) || 'EIO';
    return { ok: false, reason: code === 'ELOOP' ? 'symlink refused' : (code === 'ENOENT' ? 'file missing' : err.message) };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function parseDsseCore(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return { ok: false, reason: 'DSSE envelope must be a JSON object' };
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return { ok: false, reason: `Unsupported DSSE payloadType "${envelope.payloadType}"` };
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return { ok: false, reason: 'Invalid DSSE payload or missing signatures' };
  const sigs = envelope.signatures.filter((s) => s && typeof s === 'object' && typeof s.keyid === 'string' && s.keyid.length > 0 && decodeStrictBase64(s.sig)?.length === 64);
  if (sigs.length !== envelope.signatures.length) return { ok: false, reason: 'DSSE envelope contains malformed signature entry' };
  let verified = false; let keyId = sigs[0].keyid;
  if (publicKeyPem) {
    let pubKey;
    try {
      pubKey = crypto.createPublicKey(publicKeyPem);
      if (pubKey.asymmetricKeyType !== 'ed25519') return { ok: false, reason: `Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"` };
      keyId = keyIdForPublicKey(pubKey);
    } catch (err) { return { ok: false, reason: `Invalid Ed25519 public key: ${err.message}` }; }
    const matching = sigs.filter((s) => safeHexEqual(s.keyid, keyId));
    if (!matching.length) return { ok: false, reason: `No DSSE signature matches trusted keyid "${keyId}"` };
    const pae = dssePae(envelope.payloadType, payloadBuf);
    if (!matching.some((s) => crypto.verify(null, pae, pubKey, decodeStrictBase64(s.sig)))) return { ok: false, reason: 'Ed25519 DSSE signature verification failed' };
    verified = true;
  }
  try { return { ok: true, verified, keyId, statement: JSON.parse(payloadBuf.toString('utf8')) }; } catch (err) { return { ok: false, reason: `Invalid DSSE payload JSON: ${err.message}` }; }
}

function verifyBundleDsse(bundleRoot, dsseName, manifestName, manifest, manifestSha256, sumsDigest, opts, findings, notChecked) {
  const dssePath = path.join(bundleRoot, dsseName);
  const fail = (present, msg, keyId = null, pt = null) => { addFinding(findings, 'appliance-dsse-signature-invalid', 'BLOCKED', dsseName, msg); return emptySig(present, 'BLOCKED', keyId, pt); };
  let present = true;
  try { fs.lstatSync(dssePath); } catch (err) {
    if (err && err.code === 'ENOENT') present = false;
    else return fail(false, `Unable to inspect DSSE envelope: ${err.message}`);
  }
  if (!present) return (opts.publicKeyPem || opts.requireSigned) ? fail(false, `Required DSSE envelope "${dsseName}" is missing`) : emptySig(false, 'NOT CHECKED');
  const read = readFileStrict(dssePath, bundleRoot);
  if (!read.ok) return fail(true, `DSSE envelope unreadable (${read.reason})`);
  let envelope;
  try { envelope = JSON.parse(read.buf.toString('utf8')); } catch (err) { return fail(true, `Invalid DSSE envelope JSON: ${err.message}`); }
  const core = parseDsseCore(envelope, opts.publicKeyPem || null);
  if (!core.ok) return fail(true, core.reason);
  const st = core.statement; const pred = st && st.predicate;
  const subs = Array.isArray(st && st.subject) ? st.subject : [];
  const mSub = subs.find((s) => s && s.name === manifestName);
  const sSub = subs.find((s) => s && s.name === 'SHA256SUMS');
  const capHash = (v) => sha256Hex(Buffer.from(canonicalJson(v || {}), 'utf8'));
  const bad = !st || st._type !== IN_TOTO_STATEMENT_TYPE || st.predicateType !== APPLIANCE_PREDICATE_TYPE
    || !mSub || !safeHexEqual(mSub.digest && mSub.digest.sha256, manifestSha256) || !pred || typeof pred !== 'object'
    || (pred.manifestSha256 !== undefined && !safeHexEqual(pred.manifestSha256, manifestSha256))
    || (sumsDigest && (!sSub || !safeHexEqual(sSub.digest && sSub.digest.sha256, sumsDigest)))
    || (sumsDigest && pred.sha256sumsDigest !== undefined && !safeHexEqual(pred.sha256sumsDigest, sumsDigest))
    || (pred.fileCount !== undefined && pred.fileCount !== manifest.files.length)
    || (pred.version !== undefined && manifest.version !== undefined && pred.version !== manifest.version)
    || (pred.applianceCapabilities !== undefined && manifest.applianceCapabilities !== undefined && !safeHexEqual(capHash(pred.applianceCapabilities), capHash(manifest.applianceCapabilities)));
  if (bad) return fail(true, 'DSSE statement predicate or manifest SHA-256 binding mismatch', core.keyId, st && st.predicateType ? st.predicateType : null);
  if (!core.verified && opts.requireSigned) notChecked.push({ path: dsseName, reason: 'publicKeyPem required to verify Ed25519 DSSE signature' });
  return { present: true, verified: core.verified, bindingVerified: true, status: core.verified ? 'PASSED' : 'NOT CHECKED', keyId: core.keyId, predicateType: st.predicateType };
}

function signIntakeReceiptEnvelope(report, privateKeyPem, keyId) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 signing key, got "${privKey.asymmetricKeyType}"`);
  const derivedKeyId = keyId || keyIdForPublicKey(crypto.createPublicKey(privKey));
  const digest = report.intakeDigestSha256 || sha256Hex(Buffer.from(canonicalJson(report), 'utf8'));
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: report.manifestName || 'release-manifest.json', digest: { sha256: report.manifestSha256 || digest } }, { name: 'appliance-intake-receipt', digest: { sha256: digest } }],
    predicateType: INTAKE_RECEIPT_PREDICATE_TYPE,
    predicate: { verifiedAt: report.verifiedAt, verdict: report.verdict, exitCode: report.exitCode, version: report.version, fileCount: report.fileCount, verifiedFileCount: report.verifiedFileCount, totalBytes: report.totalBytes, manifestSha256: report.manifestSha256, sha256sumsDigest: report.sha256sumsDigest, intakeDigestSha256: digest, signature: report.signature, findings: report.findings, notChecked: report.notChecked },
  };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: derivedKeyId, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyIntakeReceiptEnvelope(envelope, publicKeyPem) {
  if (!publicKeyPem) return { ok: false, verified: false, reason: 'Ed25519 public key PEM is required' };
  const core = parseDsseCore(envelope, publicKeyPem);
  if (!core.ok) return { ok: false, verified: false, reason: core.reason };
  const st = core.statement; const pred = st && st.predicate;
  if (!st || st._type !== IN_TOTO_STATEMENT_TYPE || st.predicateType !== INTAKE_RECEIPT_PREDICATE_TYPE || !pred || !VALID_VERDICTS.has(pred.verdict)) return { ok: false, verified: false, reason: 'Invalid intake-receipt statement, predicateType, or verdict' };
  const rSub = Array.isArray(st.subject) ? st.subject.find((s) => s && s.name === 'appliance-intake-receipt') : null;
  if (!rSub || !safeHexEqual(rSub.digest && rSub.digest.sha256, pred.intakeDigestSha256)) return { ok: false, verified: false, reason: 'Intake-receipt subject digest mismatch' };
  const blocked = Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED');
  if (pred.verdict === 'PASSED' && (blocked || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0) || !(pred.verifiedFileCount > 0))) return { ok: false, verified: false, reason: 'Honesty violation in PASSED intake receipt' };
  return { ok: true, verified: true, keyId: core.keyId, verdict: pred.verdict, predicateType: st.predicateType, intakeDigestSha256: pred.intakeDigestSha256, statement: st, reason: `Verified Ed25519 DSSE appliance intake receipt (keyid=${core.keyId.slice(0, 12)}, verdict=${pred.verdict})` };
}

function finalizeReport(base, opts) {
  base.findings.sort((a, b) => cmpCp(a.ruleId, b.ruleId) || cmpCp(a.file, b.file) || cmpCp(a.message, b.message));
  base.notChecked.sort((a, b) => cmpCp(a.path, b.path) || cmpCp(a.reason, b.reason));
  const verdict = base.findings.some((f) => f.severity === 'BLOCKED') ? 'BLOCKED' : (base.notChecked.length > 0 || base.verifiedFileCount === 0 ? 'NOT CHECKED' : (base.findings.some((f) => f.severity === 'ADVISORY') ? 'ADVISORY' : 'PASSED'));
  const exitCode = verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0);
  const intakeDigestSha256 = sha256Hex(Buffer.from(canonicalJson({ manifestName: base.manifestName, manifestSha256: base.manifestSha256, sha256sumsDigest: base.sha256sumsDigest, version: base.version, fileCount: base.fileCount, verifiedFileCount: base.verifiedFileCount, totalBytes: base.totalBytes, signature: base.signature, findings: base.findings, notChecked: base.notChecked, verdict }), 'utf8'));
  const report = { ...base, verdict, exitCode, intakeDigestSha256, dsse: null };
  if (opts.privateKeyPem) report.dsse = signIntakeReceiptEnvelope(report, opts.privateKeyPem, opts.keyId);
  return report;
}

function verifyApplianceBundle(bundleDir, options = {}) {
  const base = { verifiedAt: options.issuedAt || new Date().toISOString(), bundleDir: bundleDir ? path.resolve(String(bundleDir)) : null, manifestName: null, version: null, fileCount: 0, verifiedFileCount: 0, totalBytes: 0, manifestSha256: null, sha256sumsDigest: null, signature: emptySig(false, 'NOT CHECKED'), findings: [], notChecked: [] };
  if (!bundleDir || typeof bundleDir !== 'string') { base.notChecked.push({ path: '<bundle>', reason: 'bundle directory path is required' }); return finalizeReport(base, options); }
  const resolved = path.resolve(bundleDir);
  let dirStat;
  try { dirStat = fs.lstatSync(resolved); } catch (err) { base.notChecked.push({ path: resolved, reason: err && err.code === 'ENOENT' ? 'bundle directory not found' : `bundle directory unreadable (${err.code || err.message})` }); return finalizeReport(base, options); }
  if (dirStat.isSymbolicLink()) { addFinding(base.findings, 'appliance-manifest-missing-or-corrupt', 'BLOCKED', '.', 'Bundle directory cannot be a symlink'); return finalizeReport(base, options); }
  if (!dirStat.isDirectory()) { base.notChecked.push({ path: resolved, reason: 'bundle path is not a directory' }); return finalizeReport(base, options); }
  const bundleRoot = fs.realpathSync(resolved); base.bundleDir = bundleRoot;
  if (fs.readdirSync(bundleRoot).length === 0) { base.notChecked.push({ path: bundleRoot, reason: 'bundle directory is empty' }); return finalizeReport(base, options); }

  let manifestName = null;
  for (const cand of ['release-manifest.json', 'appliance-manifest.json']) {
    try { fs.lstatSync(path.join(bundleRoot, cand)); manifestName = cand; break; } catch (err) { if (!err || err.code !== 'ENOENT') { manifestName = cand; break; } }
  }
  if (!manifestName) { addFinding(base.findings, 'appliance-manifest-missing-or-corrupt', 'BLOCKED', 'release-manifest.json', 'Manifest missing (expected release-manifest.json or appliance-manifest.json)'); return finalizeReport(base, options); }
  base.manifestName = manifestName;
  const dsseName = manifestName.replace(/\.json$/, '.dsse.json');
  const mRead = readFileStrict(path.join(bundleRoot, manifestName), bundleRoot);
  if (!mRead.ok) { addFinding(base.findings, 'appliance-manifest-missing-or-corrupt', 'BLOCKED', manifestName, `Manifest unreadable (${mRead.reason})`); return finalizeReport(base, options); }
  base.manifestSha256 = sha256Hex(mRead.buf);
  let manifest;
  try { manifest = JSON.parse(mRead.buf.toString('utf8')); } catch (err) { addFinding(base.findings, 'appliance-manifest-missing-or-corrupt', 'BLOCKED', manifestName, `Invalid manifest JSON: ${err.message}`); return finalizeReport(base, options); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || !Array.isArray(manifest.files) || !manifest.files.length || (manifest.fileCount !== undefined && manifest.fileCount !== manifest.files.length)) {
    addFinding(base.findings, 'appliance-manifest-missing-or-corrupt', 'BLOCKED', manifestName, 'Manifest must be a JSON object with non-empty files[] matching fileCount');
    return finalizeReport(base, options);
  }
  base.version = typeof manifest.version === 'string' ? manifest.version : null; base.fileCount = manifest.files.length;

  const expectSums = Boolean(manifest.sha256sumsDigest);
  const controlFiles = new Set([manifestName, dsseName, ...(expectSums ? ['SHA256SUMS'] : [])]);
  let sumsMap = null;
  if (expectSums) {
    const sRead = readFileStrict(path.join(bundleRoot, 'SHA256SUMS'), bundleRoot);
    if (!sRead.ok) addFinding(base.findings, 'appliance-manifest-missing-or-corrupt', 'BLOCKED', 'SHA256SUMS', `SHA256SUMS unreadable (${sRead.reason})`);
    else {
      base.sha256sumsDigest = sha256Hex(sRead.buf);
      if (!safeHexEqual(base.sha256sumsDigest, manifest.sha256sumsDigest)) addFinding(base.findings, 'appliance-manifest-missing-or-corrupt', 'BLOCKED', 'SHA256SUMS', 'SHA256SUMS digest does not match manifest.sha256sumsDigest');
      sumsMap = new Map();
      for (const line of sRead.buf.toString('utf8').split(/\r?\n/).filter(Boolean)) {
        const m = SUM_LINE_RE.exec(line);
        if (!m || !isSafeRelPosix(m[2], controlFiles) || sumsMap.has(m[2])) addFinding(base.findings, 'appliance-manifest-missing-or-corrupt', 'BLOCKED', 'SHA256SUMS', `Invalid or duplicate SHA256SUMS line: ${line.slice(0, 80)}`);
        else sumsMap.set(m[2], m[1]);
      }
      if (sumsMap.size !== manifest.files.length) addFinding(base.findings, 'appliance-manifest-missing-or-corrupt', 'BLOCKED', 'SHA256SUMS', `SHA256SUMS count (${sumsMap.size}) != manifest files (${manifest.files.length})`);
    }
  }

  const expectedFiles = new Map(); const packBuffers = []; let byteSum = 0;
  for (const entry of manifest.files) {
    const rel = entry && typeof entry.path === 'string' ? entry.path : '<missing-path>';
    if (!entry || !isSafeRelPosix(rel, controlFiles) || typeof entry.sha256 !== 'string' || !HEX64_RE.test(entry.sha256) || expectedFiles.has(rel)) { addFinding(base.findings, 'appliance-file-hash-mismatch', 'BLOCKED', rel, `Invalid, duplicate, or unsafe manifest entry "${rel}"`); continue; }
    const wantSha = entry.sha256.toLowerCase(); expectedFiles.set(rel, wantSha);
    if (sumsMap && !safeHexEqual(sumsMap.get(rel), wantSha)) addFinding(base.findings, 'appliance-file-hash-mismatch', 'BLOCKED', rel, `Manifest SHA-256 disagrees with SHA256SUMS for "${rel}"`);
    const fRead = readFileStrict(path.join(bundleRoot, ...rel.split('/')), bundleRoot);
    if (!fRead.ok) { addFinding(base.findings, 'appliance-file-hash-mismatch', 'BLOCKED', rel, `Bundled file check failed for "${rel}" (${fRead.reason})`); continue; }
    if (typeof entry.bytes === 'number' && fRead.bytes !== entry.bytes) { addFinding(base.findings, 'appliance-file-hash-mismatch', 'BLOCKED', rel, `Byte length mismatch for "${rel}" (expected ${entry.bytes}, got ${fRead.bytes})`); continue; }
    const actualSha = sha256Hex(fRead.buf);
    if (!safeHexEqual(actualSha, wantSha)) { addFinding(base.findings, 'appliance-file-hash-mismatch', 'BLOCKED', rel, `SHA-256 mismatch for "${rel}" (expected ${wantSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`); continue; }
    base.verifiedFileCount += 1; byteSum += fRead.bytes;
    const pm = PACK_JSON_RE.exec(rel); if (pm && pm[1] !== '_sdk') packBuffers.push({ rel, buf: fRead.buf });
  }
  base.totalBytes = byteSum;
  if (typeof manifest.totalBytes === 'number' && base.verifiedFileCount === manifest.files.length && byteSum !== manifest.totalBytes) addFinding(base.findings, 'appliance-file-hash-mismatch', 'BLOCKED', manifestName, `Total byte sum mismatch (expected ${manifest.totalBytes}, got ${byteSum})`);

  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpCp(a.name, b.name))) {
      const full = path.join(dir, ent.name); const rel = toPosix(bundleRoot, full);
      if (ent.isSymbolicLink()) { if (!expectedFiles.has(rel) && !controlFiles.has(rel)) addFinding(base.findings, 'appliance-smuggled-unlisted-file', 'BLOCKED', rel, `Symlink "${rel}" is not permitted in air-gap bundle`); }
      else if (ent.isDirectory()) { const sub = fs.realpathSync(full); if (!isContained(bundleRoot, sub) || sub !== full) addFinding(base.findings, 'appliance-smuggled-unlisted-file', 'BLOCKED', rel, `Directory "${rel}" escapes bundle root`); else walk(sub); }
      else if (ent.isFile()) { if (!controlFiles.has(rel) && !expectedFiles.has(rel)) addFinding(base.findings, 'appliance-smuggled-unlisted-file', 'BLOCKED', rel, `Unlisted file "${rel}" is not accounted for in ${manifestName}`); }
      else addFinding(base.findings, 'appliance-smuggled-unlisted-file', 'BLOCKED', rel, `Non-regular entry "${rel}" is not permitted in air-gap bundle`);
    }
  };
  walk(bundleRoot);

  base.signature = verifyBundleDsse(bundleRoot, dsseName, manifestName, manifest, base.manifestSha256, base.sha256sumsDigest, options, base.findings, base.notChecked);
  // Rule: an unverified signature is never PASSED (signed bundle with no key, or signature stripped with no key).
  if (!base.signature.verified && base.signature.status !== 'BLOCKED') {
    const why = base.signature.present ? 'DSSE envelope present but no public key given to verify it' : `no ${dsseName} signature present`;
    if (options.allowUnsigned) addFinding(base.findings, 'appliance-signature-unverified', 'ADVISORY', dsseName, `Signature not verified (${why}); accepted by --allow-unsigned`);
    else if (!base.notChecked.some((n) => n.path === dsseName)) base.notChecked.push({ path: dsseName, reason: `signature not verified: ${why}` });
  }
  if ((Object.prototype.hasOwnProperty.call(manifest, 'zeroEgress') || manifestName === 'appliance-manifest.json') && manifest.zeroEgress !== true) addFinding(base.findings, 'appliance-zero-egress-violation', 'BLOCKED', manifestName, `${manifestName} must declare zeroEgress: true`);
  for (const { rel, buf } of packBuffers) {
    let packMeta;
    try { packMeta = JSON.parse(buf.toString('utf8')); } catch (err) { addFinding(base.findings, 'appliance-zero-egress-violation', 'BLOCKED', rel, `Invalid pack.json JSON: ${err.message}`); continue; }
    if (!packMeta || packMeta.zeroEgress !== true) addFinding(base.findings, 'appliance-zero-egress-violation', 'BLOCKED', rel, `Bundled pack "${rel}" fails to declare zeroEgress: true`);
  }
  return finalizeReport(base, options);
}

const renderSummary = (report) => [
  `Appliance Bundle Intake: ${report.verdict} (${report.verifiedFileCount}/${report.fileCount} files verified, digest=${report.intakeDigestSha256.slice(0, 16)})`,
  ...report.findings.map((f) => `- [${f.severity}] ${f.ruleId} (${f.cwe}) ${f.file}: ${f.message}`),
  ...report.notChecked.map((n) => `- [NOT CHECKED] ${n.path}: ${n.reason}`),
].join('\n');

module.exports = { APPLIANCE_PREDICATE_TYPE, INTAKE_RECEIPT_PREDICATE_TYPE, RULES, verifyApplianceBundle, signIntakeReceiptEnvelope, verifyIntakeReceiptEnvelope, renderSummary, atomicWriteFile };
