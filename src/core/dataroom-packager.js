'use strict';

/**
 * Sovereign Technical Due Diligence Data-Room Evidence Packager & Offline Verifier.
 * Composes GateTest's static zero-server audit console, Ed25519 DSSE v1 envelopes,
 * and canonical SHA-256 manifests into an offline-verifiable M&A / attorney bundle.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeConsoleSnapshot } = require('./sovereign-console-snapshot');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const DATAROOM_PREDICATE_TYPE = 'https://gatetest.io/attestations/sovereign-dataroom/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_LINE_RE = /^([0-9a-f]{64}) {2}([^\0\r\n]+)$/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const EXPECTED_ARTIFACTS = Object.freeze([
  'report.json', 'attestation.ed25519.json', 'sbom.cdx.json', 'aibom.cdx.json',
  'invariants.json', 'cra-annex.dsse.json', 'ai-act-dossier.json', 'eu-ai-act.dsse.json',
  'roe-manifest.json', 'executive-scorecard.json', 'attestation-ledger.jsonl',
  'merge-attestation.dsse.json', 'correlator.json', 'license-sbom.cdx.json',
]);
const EXPECTED_SET = new Set(EXPECTED_ARTIFACTS);
const ALLOWED_EXT_RE = /\.(?:json|jsonl|sarif)$/i;
const META_FILES = new Set(['SHA256SUMS', 'dataroom-manifest.json', 'dataroom-manifest.dsse.json']);
const RESERVED_OUTPUTS = new Set(['audit-console.html', 'DATA-ROOM-INDEX.md', ...META_FILES]);

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const escMd = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const exitCodeForVerdict = (v) => ((v === 'PASSED' || v === 'ADVISORY') ? 0 : (v === 'BLOCKED' ? 1 : 2));
const isContainedPath = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
const isSafeFlatName = (n) => typeof n === 'string' && n.length > 0 && !n.includes('\0')
  && !n.includes('/') && !n.includes('\\') && n !== '.' && n !== '..' && path.basename(n) === n;

function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8'); const bb = Buffer.from(b, 'utf8');
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function resolveDirNoFollow(dirPath, label, { create = false } = {}) {
  if (typeof dirPath !== 'string' || !dirPath.trim() || dirPath.includes('\0')) return { ok: false, reason: `${label} must be a valid directory path` };
  const resolved = path.resolve(dirPath.trim());
  let lstat = null;
  try { lstat = fs.lstatSync(resolved); } catch (err) {
    if (!err || err.code !== 'ENOENT') return { ok: false, reason: `${label} unavailable: ${err.code || err.message}` };
  }
  if (lstat) {
    if (lstat.isSymbolicLink()) return { ok: false, reason: `Refusing symlink ${label}: ${resolved}` };
    if (!lstat.isDirectory()) return { ok: false, reason: `${label} is not a directory: ${resolved}` };
  } else if (create) {
    fs.mkdirSync(resolved, { recursive: true });
    if (fs.lstatSync(resolved).isSymbolicLink()) return { ok: false, reason: `Refusing symlink ${label}: ${resolved}` };
  } else {
    return { ok: false, reason: `${label} does not exist: ${resolved}` };
  }
  return { ok: true, realPath: fs.realpathSync(resolved), resolved };
}

function readRegularFileNoFollow(filePath, realRoot, maxBytes = MAX_ARTIFACT_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_FILE', reason: 'not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'TOO_LARGE', reason: `exceeds ${maxBytes} byte cap` };
    const realFile = fs.realpathSync(filePath);
    if (realRoot && !isContainedPath(realRoot, realFile)) return { ok: false, code: 'ESCAPE', reason: 'resolved path escapes root directory' };
    return { ok: true, buf: fs.readFileSync(fd), bytes: st.size, realPath: realFile };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, code: 'SYMLINK', reason: 'symlink refused via O_NOFOLLOW' };
    if (err && err.code === 'ENOENT') return { ok: false, code: 'ENOENT', reason: 'file not present' };
    return { ok: false, code: (err && err.code) || 'READ_ERR', reason: err ? (err.code || err.message) : 'read error' };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
  }
}

function readKeyPemNoFollow(pemOpt, pathOpt, label) {
  if (typeof pemOpt === 'string' && pemOpt.trim()) return { ok: true, pem: pemOpt };
  if (typeof pathOpt !== 'string' || !pathOpt.trim()) return { ok: true, pem: null };
  if (pathOpt.includes('\0')) return { ok: false, reason: `Invalid ${label} path` };
  const resolved = path.resolve(pathOpt.trim());
  const res = readRegularFileNoFollow(resolved, null, 256 * 1024);
  return res.ok ? { ok: true, pem: res.buf.toString('utf8') } : { ok: false, reason: `Unable to read ${label} "${resolved}": ${res.reason}` };
}

function atomicWriteNoFollow(realOutDir, fileName, content) {
  if (!isSafeFlatName(fileName)) throw new Error(`Refusing unsafe output filename "${fileName}"`);
  const target = path.join(realOutDir, fileName);
  if (!isContainedPath(realOutDir, target)) throw new Error(`Output target escapes outDir: ${fileName}`);
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Refusing symlink or non-regular output target: ${fileName}`);
  } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const tmpPath = path.join(realOutDir, `.gt-dr-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
    for (let w = 0; w < buf.length;) w += fs.writeSync(fd, buf, w, buf.length - w);
    fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmpPath, target);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
  return { path: target, bytes: buf.length, sha256: sha256Hex(buf) };
}

function renderDataRoomIndex({ title, client, generatedAt, verdict, entries, missingArtifacts, notChecked, signed, keyId }) {
  return [
    `# ${escMd(title)}`, '', '## Engagement Summary', '',
    `- **Client:** ${escMd(client)}`, `- **Verdict:** \`${verdict}\``, `- **Generated (UTC):** ${escMd(generatedAt)}`,
    `- **Bundle Signature:** ${signed ? `Ed25519 DSSE v1 (\`keyid=${keyId}\`)` : 'UNSIGNED (no private key supplied)'}`,
    '', '## Included Evidence Artifacts', '', '| File | Bytes | SHA-256 |', '| --- | ---: | --- |',
    ...entries.map((item) => `| \`${escMd(item.file)}\` | ${item.bytes} | \`${item.sha256}\` |`),
    '', '## Missing Expected Artifacts (Not Supplied)', '',
    ...(missingArtifacts.length ? missingArtifacts.map((m) => `- \`${escMd(m)}\` — NOT CHECKED (not present in evidence directory)`) : ['_All expected evidence artifacts were present._']),
    '', '## Not Checked / Refused Inputs', '',
    ...(notChecked.length ? notChecked.map((nc) => `- \`${escMd(nc.file)}\`: ${escMd(nc.reason)}`) : ['_No files were refused or unreadable._']),
    '', '## Offline Verification Instructions', '',
    '1. Verify file digests offline: `shasum -a 256 -c SHA256SUMS` (or `sha256sum -c SHA256SUMS`).',
    '2. Verify full bundle integrity and Ed25519 DSSE signature offline:',
    '   `gatetest-dataroom --verify <bundle-dir> --pubkey <ed25519-pub.pem> --require-signature`',
    '3. Open `audit-console.html` directly in any browser (zero scripts, zero network requests).',
    '', '> Deterministic technical verification evidence only; not legal advice.', '',
  ].join('\n');
}

function signManifestDsse(manifest, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: 'dataroom-manifest.json', digest: { sha256: sha256Hex(canonicalJson(manifest)) } }],
    predicateType: DATAROOM_PREDICATE_TYPE,
    predicate: { schemaVersion: manifest.schemaVersion, verdict: manifest.verdict, sha256sumsDigest: manifest.sha256sumsDigest, manifest },
  };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { keyId: keyid, envelope: { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] } };
}

function verifyManifestDsse(envelope, manifest, actualSumsDigest, publicKeyPem) {
  const fail = (reason, status = 'INVALID') => ({ verified: false, present: true, status, keyId: null, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('DSSE envelope is not a JSON object');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or not canonical base64');
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('DSSE envelope missing signatures');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const matching = envelope.signatures.filter((s) => s && typeof s === 'object' && safeEqualText(s.keyid, expectedKeyId));
  if (!matching.length) return fail(`DSSE keyid mismatch for trusted public key "${expectedKeyId}"`);
  const pae = dssePae(envelope.payloadType, payloadBuf);
  if (!matching.some((s) => { const b = decodeStrictBase64(s.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })) {
    return fail('DSSE Ed25519 cryptographic signature verification failed');
  }
  let stmt;
  try { stmt = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Decoded DSSE payload invalid JSON: ${err.message}`); }
  if (!stmt || stmt._type !== IN_TOTO_STATEMENT_TYPE || stmt.predicateType !== DATAROOM_PREDICATE_TYPE) return fail('DSSE statement _type or predicateType mismatch');
  const sub = Array.isArray(stmt.subject) ? stmt.subject[0] : null;
  if (!sub || sub.name !== 'dataroom-manifest.json' || !sub.digest || !safeEqualText(sub.digest.sha256, sha256Hex(canonicalJson(manifest)))) {
    return fail('Signed DSSE subject digest does not match dataroom-manifest.json');
  }
  if (!stmt.predicate || !safeEqualText(stmt.predicate.sha256sumsDigest, actualSumsDigest)) return fail('Signed DSSE sha256sumsDigest does not match SHA256SUMS');
  return { verified: true, present: true, status: 'VERIFIED', keyId: expectedKeyId, reason: `Ed25519 DSSE v1 verified (keyid=${expectedKeyId})` };
}

/** Package verified evidence, static zero-JS HTML console, index, SHA256SUMS, and optional DSSE envelope. */
function packageDataRoom(evidenceDir, outDir, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const notChecked = [];
  const failNotChecked = (reason) => ({
    ok: false, verdict: 'NOT CHECKED', exitCode: 2, reason, outDir: null, fileCount: 0, totalBytes: 0,
    includedFiles: [], missingArtifacts: [...EXPECTED_ARTIFACTS], notChecked: [...notChecked, { file: '.', reason }], signed: false, keyId: null,
  });
  const evDir = resolveDirNoFollow(evidenceDir, 'evidenceDir');
  if (!evDir.ok) return failNotChecked(evDir.reason);
  const pubKeyRes = readKeyPemNoFollow(options.publicKeyPem, options.publicKeyPath, 'publicKey');
  if (!pubKeyRes.ok) return failNotChecked(pubKeyRes.reason);
  const privKeyRes = readKeyPemNoFollow(options.privateKeyPem, options.privateKeyPath, 'privateKey');
  if (!privKeyRes.ok) return failNotChecked(privKeyRes.reason);

  let dirEntries;
  try { dirEntries = fs.readdirSync(evDir.realPath, { withFileTypes: true }).sort((a, b) => cmpStr(a.name, b.name)); }
  catch (err) { return failNotChecked(`Unable to read evidenceDir: ${err.code || err.message}`); }
  const candidateFiles = [];
  for (const ent of dirEntries) {
    if (!isSafeFlatName(ent.name) || RESERVED_OUTPUTS.has(ent.name)) continue;
    if (ent.isSymbolicLink()) { notChecked.push({ file: ent.name, reason: 'symlink refused via O_NOFOLLOW' }); continue; }
    if (!ent.isFile() || (!EXPECTED_SET.has(ent.name) && !ALLOWED_EXT_RE.test(ent.name))) continue;
    const readRes = readRegularFileNoFollow(path.join(evDir.realPath, ent.name), evDir.realPath);
    if (!readRes.ok) { notChecked.push({ file: ent.name, reason: readRes.reason }); continue; }
    candidateFiles.push({ name: ent.name, buf: readRes.buf });
  }
  if (!candidateFiles.length) return failNotChecked(notChecked.length ? 'All evidence files were refused or unreadable' : 'Evidence directory contains no verifiable evidence artifacts');

  const outRes = resolveDirNoFollow(outDir, 'outDir', { create: true });
  if (!outRes.ok) return failNotChecked(outRes.reason);
  if (outRes.realPath === evDir.realPath || isContainedPath(evDir.realPath, outRes.realPath)) return failNotChecked('outDir must be distinct from and outside evidenceDir');

  const generatedAt = typeof options.generatedAt === 'string' && options.generatedAt.trim() ? options.generatedAt.trim() : new Date().toISOString();
  const title = typeof options.title === 'string' && options.title.trim() ? options.title.trim() : 'GateTest Sovereign Technical Due Diligence Data Room';
  const client = typeof options.client === 'string' && options.client.trim() ? options.client.trim() : 'Unspecified Client';
  const copiedMap = new Map();
  for (const item of candidateFiles) {
    const w = atomicWriteNoFollow(outRes.realPath, item.name, item.buf);
    copiedMap.set(item.name, { file: item.name, bytes: w.bytes, sha256: w.sha256 });
  }
  const consolePath = path.join(outRes.realPath, 'audit-console.html');
  const snap = writeConsoleSnapshot({ evidenceDir: evDir.realPath, publicKeyPem: pubKeyRes.pem || undefined, generatedAt, outFile: consolePath });
  copiedMap.set('audit-console.html', { file: 'audit-console.html', bytes: snap.bytes, sha256: snap.sha256 });

  const verdict = (snap.verdict !== 'BLOCKED' && notChecked.length > 0) ? 'NOT CHECKED' : snap.verdict;
  const missingArtifacts = EXPECTED_ARTIFACTS.filter((name) => !copiedMap.has(name) && !notChecked.some((n) => n.file === name));
  const signerKeyId = privKeyRes.pem ? keyIdForPublicKey(crypto.createPublicKey(crypto.createPrivateKey(privKeyRes.pem))) : null;
  const indexWritten = atomicWriteNoFollow(outRes.realPath, 'DATA-ROOM-INDEX.md', renderDataRoomIndex({
    title, client, generatedAt, verdict, entries: [...copiedMap.values()].sort((a, b) => cmpStr(a.file, b.file)),
    missingArtifacts, notChecked, signed: Boolean(privKeyRes.pem), keyId: signerKeyId,
  }));
  copiedMap.set('DATA-ROOM-INDEX.md', { file: 'DATA-ROOM-INDEX.md', bytes: indexWritten.bytes, sha256: indexWritten.sha256 });

  const includedFiles = [...copiedMap.values()].sort((a, b) => cmpStr(a.file, b.file));
  const sumsWritten = atomicWriteNoFollow(outRes.realPath, 'SHA256SUMS', `${includedFiles.map((f) => `${f.sha256}  ${f.file}`).join('\n')}\n`);
  const totalBytes = includedFiles.reduce((sum, f) => sum + f.bytes, 0);
  const manifest = {
    schemaVersion: 1, title, client, generatedAt, verdict, fileCount: includedFiles.length,
    totalBytes, sha256sumsDigest: sumsWritten.sha256, includedFiles, missingArtifacts, notChecked,
  };
  const manifestWritten = atomicWriteNoFollow(outRes.realPath, 'dataroom-manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
  let dssePath = null; let keyId = null;
  if (privKeyRes.pem) {
    const signed = signManifestDsse(manifest, privKeyRes.pem);
    keyId = signed.keyId;
    dssePath = atomicWriteNoFollow(outRes.realPath, 'dataroom-manifest.dsse.json', `${JSON.stringify(signed.envelope, null, 2)}\n`).path;
  }
  return {
    ok: verdict === 'PASSED' || verdict === 'ADVISORY', verdict, exitCode: exitCodeForVerdict(verdict),
    outDir: outRes.realPath, generatedAt, consolePath, indexPath: indexWritten.path, sha256sumsPath: sumsWritten.path,
    manifestPath: manifestWritten.path, dssePath, sha256sumsDigest: sumsWritten.sha256, fileCount: includedFiles.length,
    totalBytes, includedFiles, missingArtifacts, notChecked, signed: Boolean(dssePath), keyId, manifest,
  };
}

/** Verify every SHA-256 digest, containment invariant, and optional Ed25519 DSSE signature offline. */
function verifyDataRoom(bundleDir, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const verifiedFiles = []; const tamperedFiles = []; const missingFiles = []; const extraFiles = [];
  const noSig = (status, reason, present = false) => ({ verified: false, present, status, keyId: null, reason });
  const makeRes = (verdict, reason, signature, fileCount = 0) => ({
    ok: verdict === 'PASSED' || verdict === 'ADVISORY', verdict, exitCode: exitCodeForVerdict(verdict),
    reason, fileCount, verifiedFiles, tamperedFiles, missingFiles, extraFiles, signature,
  });

  const dirRes = resolveDirNoFollow(bundleDir, 'bundleDir');
  if (!dirRes.ok) return makeRes('NOT CHECKED', dirRes.reason, noSig('NOT CHECKED', dirRes.reason));
  const pubRes = readKeyPemNoFollow(options.publicKeyPem, options.publicKeyPath, 'publicKey');
  if (!pubRes.ok) return makeRes('NOT CHECKED', pubRes.reason, noSig('NOT CHECKED', pubRes.reason));

  const sumsRes = readRegularFileNoFollow(path.join(dirRes.realPath, 'SHA256SUMS'), dirRes.realPath);
  if (!sumsRes.ok) {
    const blocked = sumsRes.code !== 'ENOENT'; (blocked ? tamperedFiles : missingFiles).push('SHA256SUMS');
    return makeRes(blocked ? 'BLOCKED' : 'NOT CHECKED', `SHA256SUMS ${sumsRes.reason}`, noSig('NOT CHECKED', 'SHA256SUMS unavailable'));
  }
  const actualSumsDigest = sha256Hex(sumsRes.buf);

  const manifestRes = readRegularFileNoFollow(path.join(dirRes.realPath, 'dataroom-manifest.json'), dirRes.realPath);
  if (!manifestRes.ok) {
    const blocked = manifestRes.code !== 'ENOENT'; (blocked ? tamperedFiles : missingFiles).push('dataroom-manifest.json');
    return makeRes(blocked ? 'BLOCKED' : 'NOT CHECKED', `dataroom-manifest.json ${manifestRes.reason}`, noSig('NOT CHECKED', 'manifest unavailable'));
  }
  let manifest;
  try { manifest = JSON.parse(manifestRes.buf.toString('utf8')); } catch (err) {
    tamperedFiles.push('dataroom-manifest.json');
    return makeRes('BLOCKED', `dataroom-manifest.json invalid JSON: ${err.message}`, noSig('INVALID', 'invalid manifest JSON'));
  }

  const listed = new Map();
  const lines = sumsRes.buf.toString('utf8').split(/\r?\n/).filter((l) => l.length > 0);
  if (!lines.length) { tamperedFiles.push('SHA256SUMS'); return makeRes('BLOCKED', 'SHA256SUMS is empty', noSig('INVALID', 'empty SHA256SUMS')); }
  for (const line of lines) {
    const m = SHA256_LINE_RE.exec(line);
    if (!m || !isSafeFlatName(m[2]) || META_FILES.has(m[2]) || listed.has(m[2])) {
      tamperedFiles.push('SHA256SUMS');
      return makeRes('BLOCKED', `Malformed or unsafe entry in SHA256SUMS: ${line.slice(0, 80)}`, noSig('INVALID', 'malformed SHA256SUMS'));
    }
    listed.set(m[2], m[1]);
  }
  for (const [fileName, expectedHex] of listed.entries()) {
    const res = readRegularFileNoFollow(path.join(dirRes.realPath, fileName), dirRes.realPath);
    if (!res.ok) (res.code === 'ENOENT' ? missingFiles : tamperedFiles).push(fileName);
    else if (safeEqualText(sha256Hex(res.buf), expectedHex)) verifiedFiles.push(fileName);
    else tamperedFiles.push(fileName);
  }
  for (const ent of fs.readdirSync(dirRes.realPath, { withFileTypes: true }).sort((a, b) => cmpStr(a.name, b.name))) {
    if (!listed.has(ent.name) && !META_FILES.has(ent.name)) extraFiles.push(ent.name);
  }
  if (!manifest || !safeEqualText(manifest.sha256sumsDigest, actualSumsDigest)) tamperedFiles.push('dataroom-manifest.json');

  const dsseRes = readRegularFileNoFollow(path.join(dirRes.realPath, 'dataroom-manifest.dsse.json'), dirRes.realPath);
  const requireSig = options.requireSignature === true;
  let signature = noSig('UNSIGNED', 'No dataroom-manifest.dsse.json present');
  let sigBlocked = false;
  if (dsseRes.ok) {
    if (!pubRes.pem) { signature = noSig(requireSig ? 'INVALID' : 'NOT CHECKED', 'Public key required to verify dataroom-manifest.dsse.json', true); sigBlocked = requireSig; }
    else {
      try { signature = verifyManifestDsse(JSON.parse(dsseRes.buf.toString('utf8')), manifest, actualSumsDigest, pubRes.pem); sigBlocked = !signature.verified; }
      catch (err) { signature = noSig('INVALID', `Invalid DSSE JSON: ${err.message}`, true); sigBlocked = true; }
    }
  } else if (dsseRes.code !== 'ENOENT') {
    tamperedFiles.push('dataroom-manifest.dsse.json'); signature = noSig('INVALID', `dataroom-manifest.dsse.json ${dsseRes.reason}`, true); sigBlocked = true;
  } else if (requireSig || pubRes.pem) {
    signature = noSig('MISSING', 'Required dataroom-manifest.dsse.json signature is missing'); sigBlocked = true;
  }

  if (tamperedFiles.length || missingFiles.length || extraFiles.length || sigBlocked) {
    const reasons = [
      tamperedFiles.length ? `tampered: ${tamperedFiles.join(', ')}` : null,
      missingFiles.length ? `missing: ${missingFiles.join(', ')}` : null,
      extraFiles.length ? `unexpected: ${extraFiles.join(', ')}` : null,
      sigBlocked ? `signature: ${signature.reason}` : null,
    ].filter(Boolean);
    return makeRes('BLOCKED', `Data-room verification failed (${reasons.join('; ')})`, signature, listed.size);
  }
  const finalVerdict = VALID_VERDICTS.has(manifest.verdict) ? manifest.verdict : 'NOT CHECKED';
  return makeRes(finalVerdict, `Verified ${verifiedFiles.length} file(s) against SHA256SUMS (${signature.status})`, signature, listed.size);
}

module.exports = { DATAROOM_PREDICATE_TYPE, EXPECTED_ARTIFACTS, packageDataRoom, verifyDataRoom };
