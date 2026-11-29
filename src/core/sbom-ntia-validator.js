'use strict';
/** Offline NTIA Minimum Elements, EU CRA Art. 13 & CycloneDX 1.6 / SPDX 2.3 SBOM/AIBOM Validator. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDirAt } = require('./walk-excludes');

const SBOM_NTIA_PREDICATE_TYPE = 'https://gatetest.io/schemas/sbom-ntia-validation/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_READ_BYTES = 16 * 1024 * 1024;
const CDX_SPECS = new Set(['1.4', '1.5', '1.6']); const SPDX_SPECS = new Set(['SPDX-2.2', 'SPDX-2.3']); const SPDX_SENTINELS = new Set(['NONE', 'NOASSERTION']);
const STRONG_HASHES = new Set(['SHA256', 'SHA384', 'SHA512', 'SHA3256', 'SHA3384', 'SHA3512', 'BLAKE2B256', 'BLAKE2B384', 'BLAKE2B512', 'BLAKE3']);
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/; const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);

const RULES = Object.freeze({
  'sbom:invalid-format-or-spec-version': Object.freeze({ verdict: 'BLOCKED', level: 'error', title: 'Unsupported SBOM/AIBOM format, specVersion, or malformed JSON' }),
  'sbom:missing-ntia-metadata': Object.freeze({ verdict: 'BLOCKED', level: 'error', title: 'Missing NTIA timestamp or author/tool provenance metadata' }),
  'sbom:missing-component-identity': Object.freeze({ verdict: 'BLOCKED', level: 'error', title: 'Missing component name/version/PURL-CPE or duplicate bom-ref/SPDXID' }),
  'sbom:broken-dependency-graph': Object.freeze({ verdict: 'BLOCKED', level: 'error', title: 'Dependency graph references unknown or dangling component ID' }),
  'sbom:missing-hashes-or-supplier': Object.freeze({ verdict: 'ADVISORY', level: 'warning', title: 'Component missing SHA-256+ cryptographic hash or supplier/publisher' }),
});

const sha256Hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const cmpAsc = (a, b) => (a < b ? -1 : (a > b ? 1 : 0)); const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const nonEmpty = (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : '');
const isIso8601 = (v) => Boolean(nonEmpty(v) && ISO_8601_RE.test(v.trim()) && !Number.isNaN(Date.parse(v.trim())));
const isKnownSpdx = (v) => Boolean(nonEmpty(v) && !SPDX_SENTINELS.has(v.trim().toUpperCase()));
const isStrongHashAlg = (v) => STRONG_HASHES.has(String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, ''));
const safeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const decodeStrictBase64 = (b64) => { if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null; const buf = Buffer.from(b64, 'base64'); return buf.toString('base64') === b64 ? buf : null; };
const isInsideRoot = (root, target) => (!root || target === root || (() => { const r = path.relative(root, target); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); })());
const mkFinding = (ruleId, file, message, component = null) => ({ ruleId, verdict: RULES[ruleId].verdict, severity: RULES[ruleId].level, file, component, message });

function readFileAtomicNoFollow(filePath, canonicalRoot = null, maxBytes = MAX_READ_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'INVALID_PATH', reason: 'invalid-path' };
  const resolved = path.resolve(filePath.trim());
  let fd = null;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, code: 'NOT_REGULAR_FILE', reason: 'not-regular-file' };
    if (stat.size > maxBytes) return { ok: false, code: 'FILE_TOO_LARGE', reason: `exceeds-${maxBytes}-bytes` };
    if (canonicalRoot && !isInsideRoot(canonicalRoot, fs.realpathSync(resolved))) return { ok: false, code: 'REALPATH_ESCAPE', reason: 'realpath-escape' };
    return { ok: true, path: resolved, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    const code = err && err.code ? err.code : 'IO_ERROR';
    return (code === 'ELOOP' || code === 'EMLINK') ? { ok: false, code: 'SYMLINK_REFUSED', reason: 'symlink-refused' } : { ok: false, code, reason: code };
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } } }
}

function writeFileAtomicNoFollow(outPath, content) {
  if (typeof outPath !== 'string' || !outPath.trim() || outPath.includes('\0')) throw Object.assign(new Error('Invalid output path'), { code: 'INVALID_PATH' });
  const resolved = path.resolve(outPath.trim());
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const dir = fs.realpathSync(path.dirname(resolved));
  const target = path.join(dir, path.basename(resolved));
  const tmpPath = path.join(dir, `.gt-sbom-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
    for (let off = 0; off < payload.length; off += fs.writeSync(fd, payload, off, payload.length - off)) { /* write loop */ }
    fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmpPath, target);
    return target;
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } }
    try { fs.unlinkSync(tmpPath); } catch { /* error-ok: tmp cleanup */ }
    throw err;
  }
}

const hasCdxTools = (m) => (Array.isArray(m.tools) && m.tools.some((t) => (isPlainObj(t) ? nonEmpty(t.name) : nonEmpty(t))))
  || (isPlainObj(m.tools) && [...(Array.isArray(m.tools.components) ? m.tools.components : []), ...(Array.isArray(m.tools.services) ? m.tools.services : [])].some((t) => isPlainObj(t) && nonEmpty(t.name)))
  || (Array.isArray(m.authors) && m.authors.some((a) => isPlainObj(a) && nonEmpty(a.name)));
const collectCdx = (list, out = [], d = 0) => {
  if (Array.isArray(list) && d <= 12) for (const it of list) { out.push(it); if (isPlainObj(it) && Array.isArray(it.components)) collectCdx(it.components, out, d + 1); }
  return out;
};

function validateCycloneDx(doc, file, findings) {
  const add = (r, m, c = null) => findings.push(mkFinding(r, file, m, c));
  const specVersion = nonEmpty(String(doc.specVersion || ''));
  if (!CDX_SPECS.has(specVersion)) add('sbom:invalid-format-or-spec-version', `Unsupported CycloneDX specVersion "${specVersion || 'missing'}"; expected 1.4, 1.5, or 1.6`);
  if (!Array.isArray(doc.components)) add('sbom:invalid-format-or-spec-version', 'CycloneDX document missing components array');
  const meta = isPlainObj(doc.metadata) ? doc.metadata : {};
  if (!isIso8601(meta.timestamp)) add('sbom:missing-ntia-metadata', 'Missing or invalid ISO-8601 metadata.timestamp');
  if (!hasCdxTools(meta)) add('sbom:missing-ntia-metadata', 'Missing metadata.tools or metadata.authors provenance');
  const seen = new Set(); const known = new Set();
  const rootRef = isPlainObj(meta.component) ? nonEmpty(meta.component['bom-ref']) : '';
  if (rootRef) { seen.add(rootRef); known.add(rootRef); }
  const comps = collectCdx(doc.components);
  for (let i = 0; i < comps.length; i += 1) {
    const c = comps[i];
    if (!isPlainObj(c)) { add('sbom:missing-component-identity', `Component at index ${i} is not an object`); continue; }
    const label = nonEmpty(c.name) || nonEmpty(c['bom-ref']) || `component[${i}]`;
    const ref = nonEmpty(c['bom-ref']);
    if (ref) { if (seen.has(ref)) add('sbom:missing-component-identity', `Duplicate bom-ref "${ref}"`, label); else { seen.add(ref); known.add(ref); } }
    if (!nonEmpty(c.name) || !nonEmpty(c.version)) add('sbom:missing-component-identity', `Component "${label}" missing required name or version`, label);
    if (!nonEmpty(c.purl).startsWith('pkg:') && !nonEmpty(c.cpe).startsWith('cpe:')) add('sbom:missing-component-identity', `Component "${label}" missing unique identifier (purl or cpe)`, label);
    const hasHash = Array.isArray(c.hashes) && c.hashes.some((h) => isPlainObj(h) && isStrongHashAlg(h.alg) && nonEmpty(h.content));
    const hasSup = (isPlainObj(c.supplier) && nonEmpty(c.supplier.name)) || nonEmpty(c.publisher);
    if (!hasHash || !hasSup) add('sbom:missing-hashes-or-supplier', `Component "${label}" missing ${[!hasHash ? 'SHA-256+ hash' : null, !hasSup ? 'supplier/publisher' : null].filter(Boolean).join(' and ')}`, label);
  }
  for (const dep of Array.isArray(doc.dependencies) ? doc.dependencies : []) {
    if (!isPlainObj(dep) || !nonEmpty(dep.ref)) { add('sbom:broken-dependency-graph', 'Dependency entry missing ref'); continue; }
    if (!known.has(dep.ref)) add('sbom:broken-dependency-graph', `Unknown dependency ref "${dep.ref}"`, dep.ref);
    for (const t of [...(Array.isArray(dep.dependsOn) ? dep.dependsOn : []), ...(Array.isArray(dep.provides) ? dep.provides : [])]) {
      if (!nonEmpty(t) || !known.has(t)) add('sbom:broken-dependency-graph', `Dangling dependency "${t || ''}" from "${dep.ref}"`, dep.ref);
    }
  }
  return { format: 'CycloneDX', specVersion: specVersion || 'unknown', componentCount: comps.length };
}

function validateSpdx(doc, file, findings) {
  const add = (r, m, c = null) => findings.push(mkFinding(r, file, m, c));
  const specVersion = nonEmpty(doc.spdxVersion);
  if (!SPDX_SPECS.has(specVersion)) add('sbom:invalid-format-or-spec-version', `Unsupported spdxVersion "${specVersion || 'missing'}"; expected SPDX-2.2 or SPDX-2.3`);
  if (!Array.isArray(doc.packages)) add('sbom:invalid-format-or-spec-version', 'SPDX document missing packages array');
  const ci = isPlainObj(doc.creationInfo) ? doc.creationInfo : {};
  if (!isIso8601(ci.created)) add('sbom:missing-ntia-metadata', 'Missing or invalid ISO-8601 creationInfo.created');
  if (!Array.isArray(ci.creators) || !ci.creators.some((c) => nonEmpty(c))) add('sbom:missing-ntia-metadata', 'Missing creationInfo.creators provenance');
  const seen = new Set(); const known = new Set();
  const rootId = nonEmpty(doc.SPDXID) || 'SPDXRef-DOCUMENT';
  seen.add(rootId); known.add(rootId);
  for (const f of Array.isArray(doc.files) ? doc.files : []) if (isPlainObj(f) && nonEmpty(f.SPDXID)) known.add(f.SPDXID.trim());
  const pkgs = Array.isArray(doc.packages) ? doc.packages : [];
  for (let i = 0; i < pkgs.length; i += 1) {
    const p = pkgs[i];
    if (!isPlainObj(p)) { add('sbom:missing-component-identity', `Package at index ${i} is not an object`); continue; }
    const label = nonEmpty(p.name) || nonEmpty(p.SPDXID) || `package[${i}]`;
    const sid = nonEmpty(p.SPDXID);
    if (!sid) add('sbom:missing-component-identity', `Package "${label}" missing SPDXID`, label);
    else if (seen.has(sid)) add('sbom:missing-component-identity', `Duplicate SPDXID "${sid}"`, label);
    else { seen.add(sid); known.add(sid); }
    if (!nonEmpty(p.name) || !isKnownSpdx(p.versionInfo)) add('sbom:missing-component-identity', `Package "${label}" missing required name or versionInfo`, label);
    const hasId = (Array.isArray(p.externalRefs) ? p.externalRefs : []).some((r) => isPlainObj(r) && ((r.referenceType === 'purl' && nonEmpty(r.referenceLocator).startsWith('pkg:')) || ((r.referenceType === 'cpe23Type' || r.referenceType === 'cpe22Type') && nonEmpty(r.referenceLocator).startsWith('cpe:'))));
    if (!hasId) add('sbom:missing-component-identity', `Package "${label}" missing purl or cpe externalRef`, label);
    const hasHash = Array.isArray(p.checksums) && p.checksums.some((c) => isPlainObj(c) && isStrongHashAlg(c.algorithm) && nonEmpty(c.checksumValue));
    const hasSup = isKnownSpdx(p.supplier) || isKnownSpdx(p.originator);
    if (!hasHash || !hasSup) add('sbom:missing-hashes-or-supplier', `Package "${label}" missing ${[!hasHash ? 'SHA-256+ checksum' : null, !hasSup ? 'supplier/originator' : null].filter(Boolean).join(' and ')}`, label);
  }
  for (const rel of Array.isArray(doc.relationships) ? doc.relationships : []) {
    if (!isPlainObj(rel)) { add('sbom:broken-dependency-graph', 'SPDX relationship entry is not an object'); continue; }
    const from = nonEmpty(rel.spdxElementId); const to = nonEmpty(rel.relatedSpdxElement);
    if (!from || (!SPDX_SENTINELS.has(from.toUpperCase()) && !known.has(from))) add('sbom:broken-dependency-graph', `Unknown spdxElementId "${from}"`);
    if (!to || (!SPDX_SENTINELS.has(to.toUpperCase()) && !known.has(to))) add('sbom:broken-dependency-graph', `Dangling relatedSpdxElement "${to}" from "${from}"`, from || null);
  }
  return { format: 'SPDX', specVersion: specVersion || 'unknown', componentCount: pkgs.length };
}

function validateSbomDocument(input, file = 'sbom.json') {
  const findings = []; const raw = typeof input === 'string' ? input : canonicalJson(input);
  let doc = input;
  if (typeof input === 'string') {
    try { doc = JSON.parse(input); } catch (err) {
      findings.push(mkFinding('sbom:invalid-format-or-spec-version', file, `Malformed JSON: ${err.message}`));
      return { document: { file, format: 'unknown', specVersion: 'unknown', componentCount: 0, sha256: sha256Hex(raw) }, findings };
    }
  }
  const meta = !isPlainObj(doc)
    ? (findings.push(mkFinding('sbom:invalid-format-or-spec-version', file, 'SBOM root must be a JSON object')), { format: 'unknown', specVersion: 'unknown', componentCount: 0 })
    : (doc.bomFormat === 'CycloneDX' ? validateCycloneDx(doc, file, findings)
      : (typeof doc.spdxVersion === 'string' && doc.spdxVersion.startsWith('SPDX-') ? validateSpdx(doc, file, findings)
        : (findings.push(mkFinding('sbom:invalid-format-or-spec-version', file, 'Unrecognized SBOM format: expected CycloneDX 1.4-1.6 or SPDX 2.2-2.3')), { format: 'unknown', specVersion: 'unknown', componentCount: 0 })));
  return { document: { file, ...meta, sha256: sha256Hex(raw) }, findings };
}

function toRelativeArtifactUri(filePath, rootDir) {
  let rel = String(filePath || 'sbom.json').replace(/\\/g, '/');
  if (rootDir && path.isAbsolute(filePath)) { const c = path.relative(rootDir, filePath).replace(/\\/g, '/'); if (c && !c.startsWith('..') && !path.isAbsolute(c)) rel = c; }
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) rel = path.posix.basename(rel);
  return rel.split('/').filter((s) => s && s !== '.' && s !== '..').join('/') || 'sbom.json';
}

const toSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest SBOM NTIA Validator', version: '1.0.0', rules: Object.entries(RULES).map(([ruleId, m]) => ({ id: ruleId, shortDescription: { text: m.title }, defaultConfiguration: { level: m.level } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.ruleId, level: f.severity, message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: toRelativeArtifactUri(f.file, report.rootDir) }, region: { startLine: 1 } } }] })),
  }],
});

function renderMarkdown(report) {
  const lines = ['# Sovereign SBOM / AIBOM NTIA & EU CRA Compliance Report', '', `- **Verdict:** ${report.verdict}`, `- **Documents Validated:** ${report.summary.documentsValidated} (Blocked: ${report.summary.blocked}, Advisory: ${report.summary.advisory}, Not Checked: ${report.notChecked.length})`, `- **Report Digest (SHA-256):** \`${report.digestSha256}\``];
  if (report.documents.length > 0) lines.push('', '| File | Format | Spec | Components | SHA-256 |', '| --- | --- | --- | ---: | --- |', ...report.documents.map((d) => `| ${d.file} | ${d.format} | ${d.specVersion} | ${d.componentCount} | \`${d.sha256.slice(0, 16)}\` |`));
  if (report.findings.length > 0) lines.push('', '## Findings', '', ...report.findings.map((f) => `- **[${f.verdict}]** \`${f.file}\` — \`${f.ruleId}\`: ${f.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', '', ...report.notChecked.map((n) => `- \`${n.file}\`: ${n.reason}`));
  return `${lines.join('\n')}\n`;
}

function signSbomValidationReport(report, privateKeyPem, opts = {}) {
  if (!isPlainObj(report) || !privateKeyPem) throw new TypeError('report object and Ed25519 private key PEM are required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: String(opts.subjectName || 'sbom-ntia-validation'), digest: { sha256: report.digestSha256 } }], predicateType: SBOM_NTIA_PREDICATE_TYPE, predicate: { verdict: report.verdict, digestSha256: report.digestSha256, summary: report.summary, documents: report.documents, notChecked: report.notChecked, findings: report.findings } };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifySbomValidationEnvelope(envelope, publicKeyPem) {
  const fail = (reason, status = 'invalid') => ({ verified: false, ok: false, status, reason });
  if (!isPlainObj(envelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Trusted Ed25519 public key PEM is required', 'not-checked');
  const payloadBuf = envelope.payloadType === DSSE_PAYLOAD_TYPE ? decodeStrictBase64(envelope.payload) : null;
  if (!payloadBuf || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope payloadType, payload, or signatures invalid');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const matching = envelope.signatures.filter((s) => isPlainObj(s) && safeHexEqual(s.keyid, expectedKeyId));
  const pae = dssePae(envelope.payloadType, payloadBuf);
  if (!matching.some((entry) => { const b = decodeStrictBase64(entry.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })) return fail('DSSE Ed25519 signature verification failed');
  let st;
  try { st = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid JSON payload: ${err.message}`); }
  const sub = isPlainObj(st) && Array.isArray(st.subject) ? st.subject[0] : null; const pred = isPlainObj(st) ? st.predicate : null;
  if (!isPlainObj(st) || st._type !== IN_TOTO_STATEMENT_TYPE || st.predicateType !== SBOM_NTIA_PREDICATE_TYPE || !isPlainObj(sub) || !isPlainObj(sub.digest) || !isPlainObj(pred) || !VALID_VERDICTS.has(pred.verdict) || !safeHexEqual(sub.digest.sha256, pred.digestSha256)) return fail('Invalid in-toto statement, predicateType, digest, or verdict');
  if (pred.verdict === 'PASSED' && (!pred.summary || pred.summary.documentsValidated === 0 || pred.summary.blocked > 0)) return fail('Honesty violation: PASSED requires validated documents and zero blocked findings');
  return { verified: true, ok: true, status: 'verified', keyId: expectedKeyId, verdict: pred.verdict, digestSha256: pred.digestSha256, reason: `Verified DSSE v1 Ed25519 SBOM validation (verdict=${pred.verdict})`, statement: st };
}

function buildReport({ rootDir, documents, findings, notChecked, opts }) {
  const rank = (v) => (v === 'BLOCKED' ? 0 : (v === 'ADVISORY' ? 1 : 2));
  documents.sort((a, b) => cmpAsc(a.file, b.file));
  findings.sort((a, b) => rank(a.verdict) - rank(b.verdict) || cmpAsc(a.file, b.file) || cmpAsc(a.ruleId, b.ruleId) || cmpAsc(a.message, b.message));
  notChecked.sort((a, b) => cmpAsc(a.file, b.file) || cmpAsc(a.reason, b.reason));
  const blocked = findings.filter((f) => f.verdict === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.verdict === 'ADVISORY').length;
  const verdict = documents.length === 0 ? 'NOT CHECKED' : (blocked > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const digestSha256 = sha256Hex(canonicalJson({ verdict, documents, findings, notChecked }));
  const report = { predicateType: SBOM_NTIA_PREDICATE_TYPE, verdict, ok: verdict === 'PASSED', exitCode: verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0), rootDir: rootDir || null, digestSha256, summary: { documentsValidated: documents.length, blocked, advisory, notChecked: notChecked.length, findingCount: findings.length }, documents, findings, notChecked };
  report.markdownReport = renderMarkdown(report);
  if (opts && opts.privateKeyPem) report.dsse = signSbomValidationReport(report, opts.privateKeyPem, opts);
  return report;
}

function validateSbomFiles(filePaths, opts = {}) {
  const documents = []; const findings = []; const notChecked = [];
  for (const fp of Array.isArray(filePaths) ? filePaths : []) {
    const r = readFileAtomicNoFollow(fp);
    if (!r.ok) { notChecked.push({ file: String(fp), reason: r.reason }); continue; }
    const res = validateSbomDocument(r.content, String(fp)); documents.push(res.document); findings.push(...res.findings);
  }
  return buildReport({ rootDir: null, documents, findings, notChecked, opts });
}

function validateSbomDirectory(targetDir, opts = {}) {
  const documents = []; const findings = []; const notChecked = [];
  if (!nonEmpty(targetDir)) return buildReport({ rootDir: null, documents, findings, notChecked: [{ file: '', reason: 'invalid-dir' }], opts });
  let root;
  try { root = fs.realpathSync(targetDir); } catch (err) { return buildReport({ rootDir: null, documents, findings, notChecked: [{ file: targetDir, reason: (err && err.code) || 'ERR_ROOT' }], opts }); }
  const visited = new Set([root]); const queue = [{ dir: root, ancestors: [], depth: 0 }];
  while (queue.length > 0) {
    const { dir, ancestors, depth } = queue.shift();
    if (depth > 20) { notChecked.push({ file: ancestors.join('/') || '.', reason: 'max-depth' }); continue; }
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpAsc(a.name, b.name)); } catch (err) { notChecked.push({ file: ancestors.join('/') || '.', reason: (err && err.code) || 'readdir-error' }); continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name); const rel = ancestors.length > 0 ? `${ancestors.join('/')}/${e.name}` : e.name;
      if (e.isSymbolicLink()) { notChecked.push({ file: rel, reason: 'symlink-refused' }); continue; }
      if (e.isDirectory()) {
        if (isExcludedDirAt(ancestors, e.name)) continue;
        let realSub; try { realSub = fs.realpathSync(full); } catch (err) { notChecked.push({ file: rel, reason: (err && err.code) || 'realpath-error' }); continue; }
        if (!isInsideRoot(root, realSub)) { notChecked.push({ file: rel, reason: 'realpath-escape' }); continue; }
        if (!visited.has(realSub)) { visited.add(realSub); queue.push({ dir: realSub, ancestors: [...ancestors, e.name], depth: depth + 1 }); }
        continue;
      }
      if (!e.isFile() || !e.name.toLowerCase().endsWith('.json')) continue;
      const r = readFileAtomicNoFollow(full, root);
      if (!r.ok) { notChecked.push({ file: rel, reason: r.reason }); continue; }
      const res = validateSbomDocument(r.content, rel); documents.push(res.document); findings.push(...res.findings);
    }
  }
  return buildReport({ rootDir: root, documents, findings, notChecked, opts });
}

module.exports = { SBOM_NTIA_PREDICATE_TYPE, RULES, readFileAtomicNoFollow, writeFileAtomicNoFollow, validateSbomDocument, validateSbomFiles, validateSbomDirectory, toSarif, renderMarkdown, signSbomValidationReport, verifySbomValidationEnvelope };
