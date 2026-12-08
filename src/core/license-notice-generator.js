'use strict';

/**
 * Offline THIRD-PARTY-NOTICES & Attribution Bundle Generator for M&A Tech DD & EU CRA.
 * Validates CycloneDX 1.6 SBOMs fail-closed, classifies SPDX licenses via `license-graph.js`,
 * emits deterministic Markdown + JSON bundles, and signs/verifies Ed25519 DSSE v1 envelopes.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { classifySpdxLicense } = require('./license-graph');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { readRegularFileNoFollow: readFileNoFollow } = require('./safe-fs');

const NOTICE_PREDICATE_TYPE = 'https://gatetest.io/attestations/third-party-notices/v1';
const MAX_SBOM_BYTES = 16 * 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED']);
const CATEGORY_RANK = Object.freeze({ 'strong-copyleft': 0, 'weak-copyleft': 1, unknown: 2, permissive: 3 });

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const escapeMd = (v) => String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const normalizeCategory = (cat) => (cat === 'permissive' || cat === 'weak-copyleft' || cat === 'strong-copyleft' ? cat : 'unknown');
const notChecked = (reason) => ({ verdict: 'NOT CHECKED', exitCode: 2, reason, noticesMarkdown: null, attributionJson: null, dsse: null });
const invalidDsse = (reason, status = 'invalid') => ({ verified: false, ok: false, status, reason });
const closeQuiet = (fd) => { if (fd !== null) { try { fs.closeSync(fd); } catch (e) { void e; } } };
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
};
const safeHexEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8'); const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
};

function extractComponentLicenseRaw(comp) {
  if (!comp || !Array.isArray(comp.licenses) || comp.licenses.length === 0) return '';
  const tokens = [];
  for (const entry of comp.licenses) {
    if (typeof entry === 'string' && entry.trim()) tokens.push(entry.trim());
    else if (entry && typeof entry === 'object') {
      const lic = entry.license && typeof entry.license === 'object' ? entry.license : null;
      const val = (typeof entry.expression === 'string' && entry.expression.trim())
        || (lic && typeof lic.id === 'string' && lic.id.trim()) || (lic && typeof lic.name === 'string' && lic.name.trim());
      if (val) tokens.push(val);
    }
  }
  return tokens.length <= 1 ? (tokens[0] || '') : tokens.join(' AND ');
}

function validateCycloneDx16(sbomDoc) {
  if (!sbomDoc || typeof sbomDoc !== 'object' || Array.isArray(sbomDoc)) return 'SBOM document must be a non-null JSON object';
  if (sbomDoc.bomFormat !== 'CycloneDX') return `Unsupported SBOM bomFormat "${String(sbomDoc.bomFormat || '')}"; expected "CycloneDX"`;
  if (sbomDoc.specVersion !== '1.6') return `Unsupported CycloneDX specVersion "${String(sbomDoc.specVersion || '')}"; expected "1.6"`;
  if (!Array.isArray(sbomDoc.components) || sbomDoc.components.length === 0) return 'CycloneDX 1.6 SBOM contains 0 components';
  for (let i = 0; i < sbomDoc.components.length; i += 1) {
    const c = sbomDoc.components[i];
    if (!c || typeof c !== 'object' || typeof c.name !== 'string' || c.name.trim() === '') return `Malformed SBOM component at index ${i}: missing non-empty name`;
  }
  return null;
}

function renderNoticesMarkdown(d) {
  const spdxCat = new Map();
  for (const c of d.components) if (!spdxCat.has(c.spdx)) spdxCat.set(c.spdx, c.category);
  const bullet = (c) => `- **${escapeMd(c.name)}@${escapeMd(c.version)}** — \`${escapeMd(c.spdx)}\` (${escapeMd(c.purl || 'no-purl')})`;
  return [
    '# THIRD-PARTY NOTICES', '', `- **Product:** ${escapeMd(d.product)}`,
    ...(d.release ? [`- **Release:** ${escapeMd(d.release)}`] : []),
    '- **Source SBOM Format:** CycloneDX 1.6',
    ...(d.serialNumber ? [`- **SBOM Serial:** \`${escapeMd(d.serialNumber)}\``] : []),
    `- **Total Components:** ${d.components.length}`, `- **Verification Verdict:** ${d.verdict}`,
    `- **Attribution Register SHA-256:** \`${d.registerDigestSha256}\``,
    '', '## License Distribution', '', '| Category | Component Count |', '| --- | ---: |',
    ...['permissive', 'weak-copyleft', 'strong-copyleft', 'unknown'].map((cat) => `| ${cat} | ${d.byCategory[cat]} |`),
    '', '| SPDX License | Category | Count |', '| --- | --- | ---: |',
    ...Object.keys(d.bySpdx).map((id) => `| ${escapeMd(id)} | ${spdxCat.get(id) || 'unknown'} | ${d.bySpdx[id]} |`),
    '', '## Strong Copyleft Review Callouts', '',
    ...(d.strongCopyleftComponents.length === 0 ? ['None detected in this CycloneDX 1.6 SBOM.']
      : ['Strong copyleft components requiring legal review prior to distribution or M&A disclosure:', '', ...d.strongCopyleftComponents.map(bullet)]),
    '', '## Unverified / Unknown License Callouts', '',
    ...(d.unknownLicenseComponents.length === 0 ? ['None — all components resolved to recognized SPDX license categories.']
      : ['Components with missing, unverified, or unrecognized license metadata requiring manual legal review:', '', ...d.unknownLicenseComponents.map(bullet)]),
    '', '## Component Attribution Register', '', '| Name | Version | PURL | SPDX | Category |', '| --- | --- | --- | --- | --- |',
    ...d.components.map((c) => `| ${escapeMd(c.name)} | ${escapeMd(c.version)} | ${escapeMd(c.purl || '-')} | ${escapeMd(c.spdx)} | ${c.category} |`),
    '', '## Integrity Digest', '', `- **Canonical Attribution Register SHA-256:** \`${d.registerDigestSha256}\``, '',
  ].join('\n');
}

function signNoticesDsse(statement, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

/** Generate deterministic THIRD-PARTY-NOTICES.md, attribution JSON, and optional DSSE envelope. */
function generateThirdPartyNotices(sbomDoc, opts = {}) {
  const validationErr = validateCycloneDx16(sbomDoc);
  if (validationErr) return notChecked(validationErr);
  const metaComp = sbomDoc.metadata && sbomDoc.metadata.component;
  const product = (typeof opts.product === 'string' && opts.product.trim()) || (metaComp && typeof metaComp.name === 'string' && metaComp.name.trim()) || 'Unnamed Product';
  const release = (typeof opts.release === 'string' && opts.release.trim()) || (metaComp && typeof metaComp.version === 'string' && metaComp.version.trim()) || null;
  const serialNumber = typeof sbomDoc.serialNumber === 'string' && sbomDoc.serialNumber.trim() ? sbomDoc.serialNumber.trim() : null;

  const components = sbomDoc.components.map((comp) => {
    const classified = classifySpdxLicense(extractComponentLicenseRaw(comp));
    const purl = (typeof comp.purl === 'string' && comp.purl.trim()) || (typeof comp['bom-ref'] === 'string' && comp['bom-ref'].trim()) || '';
    return { name: comp.name.trim(), version: typeof comp.version === 'string' && comp.version.trim() ? comp.version.trim() : 'unknown', purl, spdx: classified.normalized || 'UNKNOWN', category: normalizeCategory(classified.category) };
  }).sort((a, b) => CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category] || cmpStr(a.spdx, b.spdx) || cmpStr(a.name, b.name) || cmpStr(a.version, b.version) || cmpStr(a.purl, b.purl));

  const byCategory = { permissive: 0, 'weak-copyleft': 0, 'strong-copyleft': 0, unknown: 0 };
  const spdxCounts = new Map();
  const strongCopyleftComponents = []; const unknownLicenseComponents = [];
  for (const c of components) {
    byCategory[c.category] += 1;
    spdxCounts.set(c.spdx, (spdxCounts.get(c.spdx) || 0) + 1);
    if (c.category === 'strong-copyleft') strongCopyleftComponents.push(c);
    if (c.category === 'unknown') unknownLicenseComponents.push(c);
  }
  const bySpdx = {};
  for (const k of [...spdxCounts.keys()].sort(cmpStr)) bySpdx[k] = spdxCounts.get(k);

  let verdict = 'PASSED'; let exitCode = 0;
  if (opts.failOnStrongCopyleft === true && strongCopyleftComponents.length > 0) { verdict = 'BLOCKED'; exitCode = 1; }
  else if (unknownLicenseComponents.length > 0 || strongCopyleftComponents.length > 0 || byCategory['weak-copyleft'] > 0) verdict = 'ADVISORY';

  const registerDigestSha256 = sha256Hex(canonicalJson({ product, ...(release ? { release } : {}), components }));
  const noticesMarkdown = renderNoticesMarkdown({ product, release, serialNumber, verdict, components, byCategory, bySpdx, strongCopyleftComponents, unknownLicenseComponents, registerDigestSha256 });
  const noticesDigestSha256 = sha256Hex(noticesMarkdown);
  const attributionJson = { schemaVersion: 1, product, ...(release ? { release } : {}), componentCount: components.length, bySpdx, byCategory, strongCopyleftComponents, unknownLicenseComponents, components, noticesDigestSha256 };

  let dsse = null;
  if (opts.privateKeyPem) {
    const attributionDigestSha256 = sha256Hex(canonicalJson(attributionJson));
    const statement = {
      _type: IN_TOTO_STATEMENT_TYPE,
      subject: [{ name: 'THIRD-PARTY-NOTICES.md', digest: { sha256: noticesDigestSha256 } }, { name: 'third-party-attributions.json', digest: { sha256: attributionDigestSha256 } }],
      predicateType: NOTICE_PREDICATE_TYPE,
      predicate: { product, ...(release ? { release } : {}), verdict, componentCount: components.length, byCategory, bySpdx, strongCopyleftCount: strongCopyleftComponents.length, unknownLicenseCount: unknownLicenseComponents.length, noticesDigestSha256, attributionDigestSha256 },
    };
    try { dsse = signNoticesDsse(statement, opts.privateKeyPem); }
    catch (err) { return notChecked(`Failed to sign DSSE envelope: ${err.message}`); }
  }
  return { verdict, exitCode, noticesMarkdown, attributionJson, dsse };
}

/** Atomically read a regular file with O_RDONLY | O_NOFOLLOW + fstatSync via canonical safe-fs. */
const readRegularFileNoFollow = (filePath, maxBytes = MAX_SBOM_BYTES, rootPrefix = null) => {
  const res = readFileNoFollow(filePath, maxBytes, rootPrefix);
  if (res.ok) return { ok: true, content: res.content };
  if (res.reason === 'invalid-path') return { ok: false, code: 'EINVAL', reason: 'Invalid file path' };
  if (res.reason === 'not-regular-file') return { ok: false, code: 'NOTFILE', reason: `Refused non-regular file: ${filePath}` };
  if (res.reason === 'file-too-large') return { ok: false, code: 'EFBIG', reason: `File exceeds ${maxBytes} byte cap (${res.size} bytes)` };
  if (res.reason === 'symlink-refused') return { ok: false, code: 'ELOOP', reason: `Refused symlinked path: ${filePath}` };
  if (res.reason === 'path-escape-refused') return { ok: false, code: 'EACCES', reason: `Path escapes root directory: ${filePath}` };
  return { ok: false, code: res.code, reason: `Unable to read file (${res.code}): ${filePath}` };
};

/** Read a CycloneDX 1.6 SBOM file safely with O_NOFOLLOW and generate third-party notices. */
function generateNoticesFromSbomFile(sbomPath, opts = {}) {
  const fileRes = readRegularFileNoFollow(sbomPath, opts.maxBytes || MAX_SBOM_BYTES);
  if (!fileRes.ok) return notChecked(fileRes.reason);
  let parsed;
  try { parsed = JSON.parse(fileRes.content); } catch (err) { return notChecked(`Malformed SBOM JSON: ${err.message}`); }
  return generateThirdPartyNotices(parsed, opts);
}

function ensureRealOutputDir(outDir) {
  if (typeof outDir !== 'string' || outDir.trim() === '' || outDir.includes('\0')) return { ok: false, reason: 'Invalid output directory path' };
  const openDir = () => {
    let fd = null;
    try {
      fd = fs.openSync(outDir, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      return fs.fstatSync(fd).isDirectory() ? { ok: true } : { ok: false, reason: `Output path is not a directory: ${outDir}` };
    } catch (err) {
      const code = err && err.code;
      return { ok: false, code, reason: code === 'ELOOP' ? `Refused symlinked output directory: ${outDir}` : `Cannot open output directory (${code}): ${outDir}` };
    } finally { closeQuiet(fd); }
  };
  const first = openDir();
  if (first.ok || first.code !== 'ENOENT') return first;
  try { fs.mkdirSync(outDir, { recursive: true, mode: 0o755 }); } catch (err) { return { ok: false, reason: `Cannot create output directory (${err && err.code}): ${outDir}` }; }
  return openDir();
}

function atomicWriteNoFollow(targetPath, content) {
  let probeFd = null;
  try {
    probeFd = fs.openSync(targetPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!fs.fstatSync(probeFd).isFile()) return { ok: false, reason: `Refused non-regular output file: ${targetPath}` };
  } catch (err) {
    if (err && err.code === 'ELOOP') return { ok: false, reason: `Refused symlinked output file: ${targetPath}` };
    if (!err || err.code !== 'ENOENT') return { ok: false, reason: `Cannot inspect output file (${err && err.code}): ${targetPath}` };
  } finally { closeQuiet(probeFd); }
  const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o644);
    fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmpPath, targetPath);
    return { ok: true };
  } catch (err) {
    closeQuiet(fd); try { fs.unlinkSync(tmpPath); } catch (e) { void e; }
    return { ok: false, reason: `Atomic write failed for ${targetPath}: ${err.message}` };
  }
}

/** Atomically write THIRD-PARTY-NOTICES.md, attribution JSON, and optional DSSE JSON with O_NOFOLLOW. */
function writeThirdPartyNotices(result, outDir) {
  if (!result || typeof result.noticesMarkdown !== 'string' || !result.attributionJson) return { ok: false, exitCode: 2, reason: 'No generated notice bundle available to write', files: [] };
  const dirCheck = ensureRealOutputDir(outDir);
  if (!dirCheck.ok) return { ok: false, exitCode: 2, reason: dirCheck.reason, files: [] };
  const resolvedOut = path.resolve(outDir);
  const targets = [
    { file: path.join(resolvedOut, 'THIRD-PARTY-NOTICES.md'), content: result.noticesMarkdown },
    { file: path.join(resolvedOut, 'third-party-attributions.json'), content: `${JSON.stringify(result.attributionJson, null, 2)}\n` },
    ...(result.dsse ? [{ file: path.join(resolvedOut, 'third-party-notices.dsse.json'), content: `${JSON.stringify(result.dsse, null, 2)}\n` }] : []),
  ];
  const files = [];
  for (const t of targets) {
    const w = atomicWriteNoFollow(t.file, t.content);
    if (!w.ok) return { ok: false, exitCode: 2, reason: w.reason, files };
    files.push(t.file);
  }
  return { ok: true, exitCode: 0, outDir: resolvedOut, files };
}

/** Fail-closed Ed25519 DSSE v1 verification for a third-party notices attestation. */
function verifyThirdPartyNoticesDsse(dsseEnvelope, publicKeyPem) {
  if (!dsseEnvelope || typeof dsseEnvelope !== 'object' || Array.isArray(dsseEnvelope)) return invalidDsse('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return invalidDsse('No Ed25519 public key provided', 'not-checked');
  if (dsseEnvelope.payloadType !== DSSE_PAYLOAD_TYPE) return invalidDsse(`Unsupported DSSE payloadType "${String(dsseEnvelope.payloadType || '')}"`);
  const payloadBuf = decodeStrictBase64(dsseEnvelope.payload);
  if (!payloadBuf) return invalidDsse('DSSE payload is missing or invalid canonical base64');
  if (!Array.isArray(dsseEnvelope.signatures) || dsseEnvelope.signatures.length === 0) return invalidDsse('DSSE envelope has no signatures');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return invalidDsse(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return invalidDsse(`Invalid public key PEM: ${err.message}`); }
  const matching = dsseEnvelope.signatures.filter((s) => s && typeof s === 'object' && safeHexEqual(s.keyid, expectedKeyId));
  if (matching.length === 0) return invalidDsse(`No signature matches trusted public key "${expectedKeyId}"`);
  const pae = dssePae(dsseEnvelope.payloadType, payloadBuf);
  let sigValid = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pubKey, sigBuf)) { sigValid = true; break; } } catch (err) { return invalidDsse(`Signature verification error: ${err.message}`); }
  }
  if (!sigValid) return invalidDsse('Ed25519 DSSE signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return invalidDsse(`Decoded DSSE payload is not valid JSON: ${err.message}`); }
  if (!statement || typeof statement !== 'object' || statement._type !== IN_TOTO_STATEMENT_TYPE) return invalidDsse('Invalid in-toto Statement v1 _type');
  if (statement.predicateType !== NOTICE_PREDICATE_TYPE) return invalidDsse(`Unexpected predicateType "${String(statement.predicateType || '')}"`);
  const pred = statement.predicate;
  if (!pred || typeof pred !== 'object' || !VALID_VERDICTS.has(pred.verdict) || !SHA256_HEX_RE.test(String(pred.noticesDigestSha256 || ''))) return invalidDsse('Invalid third-party notices attestation predicate');
  return { verified: true, ok: true, status: 'verified', keyId: expectedKeyId, verdict: pred.verdict, statement, reason: `DSSE v1 Ed25519 third-party notices verified (keyid=${expectedKeyId}, verdict=${pred.verdict})` };
}

module.exports = { NOTICE_PREDICATE_TYPE, generateThirdPartyNotices, generateNoticesFromSbomFile, writeThirdPartyNotices, verifyThirdPartyNoticesDsse, readRegularFileNoFollow };
