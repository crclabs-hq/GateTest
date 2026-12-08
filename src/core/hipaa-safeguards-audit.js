'use strict';

/**
 * Offline Zero-Egress HIPAA Security Rule (45 CFR §164.312) Technical-Safeguards Evidence Auditor.
 * Deterministic SHA-256 digests, O_NOFOLLOW atomic I/O, four-state honesty, safeguardsMatrix[], SARIF 2.1.0, Markdown, Ed25519 DSSE v1.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { isExcludedDirAt } = require('./walk-excludes');
const { standingFor } = require('./rule-standing');
const { stripJsonc } = require('./jsonc');
const PKG_VERSION = require('../../package.json').version;

const HIPAA_SAFEGUARDS_PREDICATE_TYPE = 'https://gatetest.io/technical-evidence/hipaa-safeguards-audit/v1';
const DISCLAIMER = 'Technical evidence only. This is not an attestation, certification or assessment of legal or regulatory compliance.';
const NO_EVIDENCE_REASON = 'no evidence for this control found in the files read';
const MODULE_NAME = 'hipaaSafeguards';
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const MAX_EVIDENCE_BYTES = 4 * 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const EVIDENCE_FILE_RE = /\.(?:json|ya?ml|toml|ini|conf|cfg|env|properties)$/i;
const DOTENV_FILE_RE = /^\.env(?:\.[A-Za-z0-9_.-]+)?$/i;
const CLINICAL_HINT_RE = /(?:fhir|hl7|e?phi|ehr|emr|clinical|patient|dicom|hipaa)/i;
const CLEARTEXT_SCHEME_RE = /^(?:http|ftp):\/\//i;
const NUM_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;
const RDONLY_NF = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const WR_EXCL_NF = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);

// Citations per 45 CFR 164.312: (a)(2)(i) unique user identification, (ii) emergency access procedure,
// (iii) automatic logoff, (iv) encryption and decryption; (b) audit controls; (c)(1) integrity; (e)(1) transmission security.
const SAFEGUARD_DEFS = Object.freeze([
  Object.freeze({ citation: '164.312(a)(2)(i)', ruleId: 'hipaa-164-312-a-shared-clinical-account', cwe: 'CWE-287', safeguard: 'Unique User Identification' }),
  Object.freeze({ citation: '164.312(a)(2)(ii)', ruleId: 'hipaa-164-312-a-2-ii-emergency-access-unlogged', cwe: 'CWE-778', safeguard: 'Emergency Access Procedure' }),
  Object.freeze({ citation: '164.312(a)(2)(iii)', ruleId: 'hipaa-164-312-a-auto-logoff-disabled', cwe: 'CWE-613', safeguard: 'Automatic Logoff' }),
  Object.freeze({ citation: '164.312(a)(2)(iv)', ruleId: 'hipaa-164-312-a-2-iv-ephi-encryption-off', cwe: 'CWE-311', safeguard: 'Encryption and Decryption of ePHI (at rest)' }),
  Object.freeze({ citation: '164.312(b)', ruleId: 'hipaa-164-312-b-phi-audit-controls-off', cwe: 'CWE-778', safeguard: 'Audit Controls' }),
  Object.freeze({ citation: '164.312(c)(1)', ruleId: 'hipaa-164-312-c-phi-integrity-unverified', cwe: 'CWE-354', safeguard: 'Integrity' }),
  Object.freeze({ citation: '164.312(e)(1)', ruleId: 'hipaa-164-312-e-ephi-cleartext-transmission', cwe: 'CWE-319', safeguard: 'Transmission Security' }),
]);
const SAFEGUARD_BY_CITATION = new Map(SAFEGUARD_DEFS.map((d) => [d.citation, d]));
const SHARED_KEYS = new Set(['sharedaccount', 'allowsharedlogin', 'sharedclinicalaccount', 'sharedlogin']);
const TIMEOUT_KEYS = new Set(['idletimeoutminutes', 'sessiontimeoutminutes']);
const AUDIT_KEYS = new Set(['phiauditlog', 'ephiauditlog', 'auditaccess']);
const PLAINTEXT_KEYS = new Set(['logephiplaintext', 'logphiplaintext']);
const ENCRYPTION_KEYS = new Set(['ephiencrypted', 'phiencrypted', 'backupencrypted']);
const INTEGRITY_KEYS = new Set(['integritychecksums', 'phiintegritycheck']);
const TLS_KEYS = new Set(['tlsverify', 'verifytls', 'rejectunauthorized']);

const sha256Hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const normKey = (v) => String(v || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
const isEvidenceFilename = (n) => n !== 'package-lock.json' && (EVIDENCE_FILE_RE.test(n) || DOTENV_FILE_RE.test(n));
const closeQuiet = (fd) => { if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; /* error-ok: best-effort close */ } } };
const decodeStrictBase64 = (b64) => (typeof b64 === 'string' && b64 && b64.length % 4 === 0 && STRICT_B64_RE.test(b64) ? ((buf) => (buf.toString('base64') === b64 ? buf : null))(Buffer.from(b64, 'base64')) : null);
const safeEqualText = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const asBool = (v) => (typeof v === 'boolean' ? v : (typeof v === 'string' ? (/^true$/i.test(v.trim()) ? true : (/^false$/i.test(v.trim()) ? false : null)) : null));
const asNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && NUM_LITERAL_RE.test(v.trim()) ? Number(v.trim()) : null));

/** Atomically read a regular file with O_RDONLY | O_NOFOLLOW + fstatSync (zero TOCTOU). */
function readRegularFileNoFollow(filePath, maxBytes = MAX_EVIDENCE_BYTES, rootPrefix = null) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'EINVAL', reason: 'invalid-path' };
  const resolved = path.resolve(filePath); let fd = null;
  try {
    fd = fs.openSync(resolved, RDONLY_NF);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOTFILE', reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, code: 'EFBIG', reason: 'file-too-large' };
    if (rootPrefix !== null && rootPrefix !== undefined) {
      if (typeof rootPrefix !== 'string' || !rootPrefix.trim() || rootPrefix.includes('\0')) return { ok: false, code: 'EACCES', reason: 'path-escape-refused' };
      const resolvedRoot = path.resolve(rootPrefix);
      let realRoot;
      try { realRoot = fs.realpathSync(resolvedRoot); } catch { return { ok: false, code: 'EACCES', reason: 'path-escape-refused' }; }
      const sepRoot = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
      const real = fs.realpathSync(resolved);
      if (!real.startsWith(sepRoot)) return { ok: false, code: 'EACCES', reason: 'path-escape-refused' };
      const rel = path.relative(resolvedRoot, resolved);
      const expected = (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) ? path.join(realRoot, rel) : resolved;
      if (real !== expected) return { ok: false, code: 'ELOOP', reason: 'symlink-refused' };
    }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) { const code = (err && err.code) || 'EIO'; return { ok: false, code, reason: code === 'ELOOP' ? 'symlink-refused' : `read-error:${code}` }; }
  finally { closeQuiet(fd); }
}

/** Atomically write a file via O_CREAT | O_EXCL | O_NOFOLLOW temp file + fsync + rename. */
function atomicWriteNoFollow(targetPath, content) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) return { ok: false, reason: 'Invalid output path' };
  const resolved = path.resolve(targetPath); const parentDir = path.dirname(resolved);
  let dirFd = null; let probeFd = null; let fd = null;
  try { fs.mkdirSync(parentDir, { recursive: true, mode: 0o755 }); dirFd = fs.openSync(parentDir, RDONLY_NF); if (!fs.fstatSync(dirFd).isDirectory()) return { ok: false, reason: `Parent path is not a directory: ${parentDir}` }; }
  catch (err) { return { ok: false, reason: err && err.code === 'ELOOP' ? `Refused symlinked parent dir: ${parentDir}` : `Cannot access parent dir: ${err.message}` }; }
  finally { closeQuiet(dirFd); }
  try { probeFd = fs.openSync(resolved, RDONLY_NF); if (!fs.fstatSync(probeFd).isFile()) return { ok: false, reason: `Refused non-regular output file: ${resolved}` }; }
  catch (err) { if (err && err.code === 'ELOOP') return { ok: false, reason: `Refused symlinked output file: ${resolved}` }; if (!err || err.code !== 'ENOENT') return { ok: false, reason: `Cannot inspect output file: ${err.message}` }; }
  finally { closeQuiet(probeFd); }
  const tmpPath = `${resolved}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fd = fs.openSync(tmpPath, WR_EXCL_NF, 0o644);
    fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmpPath, resolved);
    return { ok: true, path: resolved };
  } catch (err) { closeQuiet(fd); try { fs.unlinkSync(tmpPath); } catch (e) { void e; /* error-ok: best-effort temp cleanup */ } return { ok: false, reason: `Atomic write failed: ${err.message}` }; }
}

function parseJsonEvidence(content) {
  let doc;
  try { doc = JSON.parse(content); } catch (err) {
    void err; /* error-ok: retried below as JSONC (tsconfig.json, .vscode/*.json) */
    try { doc = JSON.parse(stripJsonc(content)); } catch (err2) { return { error: `invalid-json:${err2.message}` }; }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { error: 'json-not-object' };
  const lines = content.split(/\r?\n/); const entries = [];
  const lineOf = (key) => { const idx = lines.findIndex((l) => l.includes(`"${key}"`)); return idx === -1 ? 1 : idx + 1; };
  const visit = (node, prefix) => {
    if (Array.isArray(node)) { node.forEach((item, idx) => visit(item, `${prefix}[${idx}]`)); return; }
    if (!node || typeof node !== 'object') return;
    for (const key of Object.keys(node).sort(cmpStr)) {
      const val = node[key]; const keyPath = prefix ? `${prefix}.${key}` : key;
      if (val !== null && typeof val === 'object') visit(val, keyPath);
      else entries.push({ key, keyPath, norm: normKey(key), value: val, line: lineOf(key) });
    }
  };
  visit(doc, '');
  return { format: 'json', entries };
}

function parseScalar(raw) {
  const s = String(raw || '').trim();
  const dq = /^"((?:[^"\\]|\\.)*)"(?:\s*#.*)?$/.exec(s);
  if (dq) return dq[1];
  const sq = /^'([^']*)'(?:\s*#.*)?$/.exec(s);
  if (sq) return sq[1];
  const unq = s.replace(/\s+#.*$/, '').replace(/,\s*$/, '').trim();
  return /^true$/i.test(unq) ? true : (/^false$/i.test(unq) ? false : (NUM_LITERAL_RE.test(unq) ? Number(unq) : unq));
}

function parseConfigEvidence(content) {
  const entries = []; const lines = content.split(/\r?\n/); let section = '';
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith(';') || trimmed === '---' || trimmed === '...') continue;
    const sec = /^\[([A-Za-z0-9_.-]+)\]$/.exec(trimmed);
    if (sec) { section = sec[1]; continue; }
    const m = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*[:=]\s*(.+)$/.exec(trimmed.replace(/^(?:export\s+|-\s+)/, ''));
    if (!m) continue;
    const val = parseScalar(m[2]);
    if (val !== '' && val !== '{' && val !== '[') entries.push({ key: m[1], keyPath: section ? `${section}.${m[1]}` : m[1], norm: normKey(m[1]), value: val, line: i + 1 });
  }
  return { format: 'config', entries };
}

/** BLOCKED only for a rule with proven standing in the rule-standing ledger (none today); otherwise ADVISORY. */
function severityFor(ruleId, ledger) {
  const stamp = standingFor(ruleId, MODULE_NAME, ledger ? { ledger } : {});
  return stamp && stamp.state === 'proven' ? 'BLOCKED' : 'ADVISORY';
}

function evaluateEntries(relPath, entries, findings, evidence, ledger) {
  const push = (citation, e, message) => { const d = SAFEGUARD_BY_CITATION.get(citation); findings.push({ ruleId: d.ruleId, citation, severity: severityFor(d.ruleId, ledger), cwe: d.cwe, file: relPath, line: e.line || 1, setting: e.keyPath, message }); };
  const ok = (citation, e, signal) => evidence.push({ citation, file: relPath, line: e.line || 1, setting: e.keyPath, signal });
  for (const e of entries) {
    const b = asBool(e.value); const n = asNum(e.value); const str = typeof e.value === 'string' ? e.value.trim() : '';
    if (SHARED_KEYS.has(e.norm)) { if (b === true) push('164.312(a)(2)(i)', e, `Shared clinical account login enabled via "${e.keyPath}".`); else if (b === false) ok('164.312(a)(2)(i)', e, 'shared logins disabled'); }
    if (e.norm === 'uniqueuserid') { if (b === false) push('164.312(a)(2)(i)', e, `Unique user identification disabled via "${e.keyPath}".`); else if (b === true) ok('164.312(a)(2)(i)', e, 'unique user identification enabled'); }
    if (e.norm === 'breakglassaudit') { if (b === false) push('164.312(a)(2)(ii)', e, `Unlogged emergency break-glass access permitted via "${e.keyPath}".`); else if (b === true) ok('164.312(a)(2)(ii)', e, 'emergency access is audited'); }
    if (e.norm === 'autologoff' || e.norm === 'automaticlogoff') { if (b === false) push('164.312(a)(2)(iii)', e, `Automatic session logoff disabled via "${e.keyPath}".`); else if (b === true) ok('164.312(a)(2)(iii)', e, 'automatic logoff enabled'); }
    if (TIMEOUT_KEYS.has(e.norm) && n !== null) { if (n <= 0) push('164.312(a)(2)(iii)', e, `Automatic logoff idle timeout disabled (${e.keyPath}=${n}).`); else ok('164.312(a)(2)(iii)', e, `idle timeout ${n} minutes`); }
    if (e.norm === 'sessionttlhours' && n !== null) { if (n > 24) push('164.312(a)(2)(iii)', e, `Session TTL is ${n}h (${e.keyPath}); GateTest flags more than 24h as a heuristic, 45 CFR 164.312(a)(2)(iii) sets no numeric limit.`); else if (n > 0) ok('164.312(a)(2)(iii)', e, `session TTL ${n}h`); }
    if (AUDIT_KEYS.has(e.norm)) { if (b === false) push('164.312(b)', e, `PHI access audit controls disabled via "${e.keyPath}".`); else if (b === true) ok('164.312(b)', e, 'PHI access auditing enabled'); }
    if (PLAINTEXT_KEYS.has(e.norm)) { if (b === true) push('164.312(b)', e, `Plaintext ePHI logging enabled via "${e.keyPath}".`); else if (b === false) ok('164.312(b)', e, 'plaintext ePHI logging disabled'); }
    if (e.norm === 'auditretentiondays' && n !== null && n >= 0) { if (n < 2190) push('164.312(b)', e, `Audit log retention is ${n}d, below 6 years (2190d), the 45 CFR 164.316(b)(2)(i) documentation-retention period (GateTest heuristic; audit-log retention has no numeric rule).`); else ok('164.312(b)', e, `audit retention ${n} days`); }
    if (ENCRYPTION_KEYS.has(e.norm)) { if (b === false) push('164.312(a)(2)(iv)', e, `ePHI encryption at rest disabled via "${e.keyPath}".`); else if (b === true) ok('164.312(a)(2)(iv)', e, 'ePHI encryption at rest enabled'); }
    if (INTEGRITY_KEYS.has(e.norm)) { if (b === false) push('164.312(c)(1)', e, `ePHI integrity verification disabled via "${e.keyPath}".`); else if (b === true) ok('164.312(c)(1)', e, 'ePHI integrity verification enabled'); }
    if (TLS_KEYS.has(e.norm)) { if (b === false) push('164.312(e)(1)', e, `TLS certificate verification disabled via "${e.keyPath}".`); else if (b === true) ok('164.312(e)(1)', e, 'TLS certificate verification enabled'); }
    if (str && (CLINICAL_HINT_RE.test(e.keyPath) || CLINICAL_HINT_RE.test(str))) {
      if (CLEARTEXT_SCHEME_RE.test(str)) push('164.312(e)(1)', e, `Cleartext transport scheme configured for ePHI/FHIR/HL7 endpoint "${e.keyPath}".`);
      else if (/^https:\/\//i.test(str)) ok('164.312(e)(1)', e, 'https endpoint for clinical data');
    }
  }
}

function buildSafeguardsMatrix(findings, evidence) {
  return SAFEGUARD_DEFS.map((def) => {
    const matched = findings.filter((f) => f.citation === def.citation);
    const ev = evidence.filter((e) => e.citation === def.citation);
    const blockingCount = matched.filter((f) => f.severity === 'BLOCKED').length;
    const advisoryCount = matched.filter((f) => f.severity === 'ADVISORY').length;
    const status = blockingCount > 0 ? 'BLOCKED' : (advisoryCount > 0 ? 'ADVISORY' : (ev.length > 0 ? 'PASSED' : 'NOT CHECKED'));
    const first = ev[0];
    return { citation: def.citation, ruleId: def.ruleId, safeguard: def.safeguard, status, evidenceCount: ev.length, findingCount: matched.length, blockingCount, advisoryCount, ...(status === 'NOT CHECKED' ? { reason: NO_EVIDENCE_REASON } : {}), ...(first && status === 'PASSED' ? { evidenceAt: `${first.file}:${first.line}` } : {}) };
  });
}

function discoverEvidenceFiles(rootDir) {
  const files = []; const notChecked = []; const resolved = path.resolve(rootDir); let fd = null;
  try { fd = fs.openSync(resolved, RDONLY_NF); if (!fs.fstatSync(fd).isDirectory()) return { ok: false, files, notChecked: [{ path: resolved, reason: 'not-a-directory' }] }; }
  catch (err) { return { ok: false, files, notChecked: [{ path: resolved, reason: err && err.code === 'ELOOP' ? 'symlink-refused' : `dir-error:${(err && err.code) || 'EIO'}` }] }; }
  finally { closeQuiet(fd); }
  const realRoot = fs.realpathSync(resolved); const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const walk = (curDir, ancestors, depth) => {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch (err) { notChecked.push({ path: toPosix(path.relative(realRoot, curDir) || '.'), reason: `readdir-error:${(err && err.code) || 'EIO'}` }); return; }
    entries.sort((a, b) => cmpStr(a.name, b.name));
    for (const entry of entries) {
      const full = path.join(curDir, entry.name); const rel = toPosix(path.relative(realRoot, full));
      if (entry.isSymbolicLink()) { if (isEvidenceFilename(entry.name)) notChecked.push({ path: rel, reason: 'symlink-refused' }); continue; }
      if (entry.isDirectory()) { if (!isExcludedDirAt(ancestors, entry.name)) walk(full, [...ancestors, entry.name], depth + 1); }
      else if (entry.isFile() && isEvidenceFilename(entry.name)) files.push({ full, rel });
    }
  };
  walk(realRoot, [], 0);
  return { ok: true, realRoot, rootPrefix, files, notChecked };
}

function renderMarkdown(report) {
  const lines = [
    `# HIPAA Technical Safeguards Evidence Report (45 CFR §164.312): ${report.verdict}`,
    `> ${DISCLAIMER}`,
    ...(report.partial ? [`> PARTIAL: ${report.partial}`] : []),
    `- Files audited: ${report.inspectedFiles.length} | Blocking: ${report.counts.blocking} | Advisory: ${report.counts.advisory} | Not checked: ${report.notChecked.length} | Evidence SHA-256: \`${report.evidenceDigestSha256}\``,
    '', '## Safeguards Matrix', '| Citation | Safeguard | Status | Evidence items | Findings | Evidence at / reason |', '| --- | --- | --- | ---: | ---: | --- |',
    ...report.safeguardsMatrix.map((m) => `| ${m.citation} | ${m.safeguard} | ${m.status} | ${m.evidenceCount} | ${m.findingCount} | ${m.evidenceAt ? `\`${m.evidenceAt}\`` : (m.reason || '')} |`),
  ];
  if (report.findings.length > 0) lines.push('', '## Findings', ...report.findings.map((f) => `- **[${f.severity}]** \`${f.ruleId}\` (${f.citation}, ${f.cwe}) — \`${f.file}:${f.line}\`: ${f.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', ...report.notChecked.map((nc) => `- \`${nc.path}\` (${nc.reason})`));
  return `${lines.join('\n')}\n`;
}

function toSarif(report) {
  const rulesById = new Map();
  const results = (report.findings || []).map((f) => {
    const level = f.severity === 'BLOCKED' ? 'error' : 'warning';
    if (!rulesById.has(f.ruleId)) rulesById.set(f.ruleId, { id: f.ruleId, shortDescription: { text: `HIPAA ${f.citation} rule ${f.ruleId}` }, defaultConfiguration: { level }, properties: { citation: f.citation, cwe: f.cwe } });
    return { ruleId: f.ruleId, level, message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: toPosix(f.file) }, region: { startLine: f.line > 0 ? f.line : 1 } } }], properties: { severity: f.severity, citation: f.citation, cwe: f.cwe, setting: f.setting || null } };
  });
  return { $schema: SARIF_SCHEMA, version: '2.1.0', runs: [{ tool: { driver: { name: 'GateTest HIPAA Safeguards Auditor', version: PKG_VERSION, informationUri: 'https://gatetest.io', rules: [...rulesById.entries()].sort((a, b) => cmpStr(a[0], b[0])).map(([, d]) => d) } }, results, properties: { disclaimer: DISCLAIMER, verdict: report.verdict, evidenceDigestSha256: report.evidenceDigestSha256, safeguardsMatrix: report.safeguardsMatrix, notCheckedCount: (report.notChecked || []).length } }] };
}

function signHipaaAuditReport(report, privateKeyPem, keyId) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: report.subjectName || 'hipaa-safeguards-audit', digest: { sha256: report.evidenceDigestSha256 } }], predicateType: HIPAA_SAFEGUARDS_PREDICATE_TYPE, predicate: { disclaimer: DISCLAIMER, verdict: report.verdict, exitCode: report.exitCode, evidenceDigestSha256: report.evidenceDigestSha256, reportDigestSha256: report.reportDigestSha256, safeguardsMatrix: report.safeguardsMatrix, filesAudited: report.inspectedFiles, findings: report.findings, notChecked: report.notChecked } }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyHipaaAuditEnvelope(envelope, publicKeyPem, opts = {}) {
  const fail = (reason, status = 'invalid') => ({ verified: false, ok: false, status, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Ed25519 public key PEM is required', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${String(envelope.payloadType || '')}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or invalid canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope has no signatures');
  let pubKey; let expectedKeyId;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`); expectedKeyId = opts.keyId || keyIdForPublicKey(pubKey); }
  catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const candidates = opts.keyId ? envelope.signatures.filter((s) => s && typeof s === 'object' && safeEqualText(s.keyid, expectedKeyId)) : envelope.signatures;
  let matchedKeyId = null;
  for (const entry of candidates) {
    const sigBuf = entry && typeof entry === 'object' ? decodeStrictBase64(entry.sig) : null;
    if (sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf)) { matchedKeyId = entry.keyid || expectedKeyId; break; }
  }
  if (!matchedKeyId) return fail('Ed25519 DSSE signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== HIPAA_SAFEGUARDS_PREDICATE_TYPE) return fail('Unexpected in-toto statement or predicateType');
  const pred = statement.predicate;
  if (!pred || !VALID_VERDICTS.has(pred.verdict) || !SHA256_HEX_RE.test(String(pred.evidenceDigestSha256 || '')) || !Array.isArray(pred.safeguardsMatrix)) return fail('Invalid HIPAA safeguards predicate');
  if (!safeEqualText(pred.reportDigestSha256, sha256Hex(canonicalJson({ verdict: pred.verdict, evidenceDigestSha256: pred.evidenceDigestSha256, safeguardsMatrix: pred.safeguardsMatrix, findings: pred.findings, notChecked: pred.notChecked })))) return fail('Predicate reportDigestSha256 mismatch');
  const hasBlocking = Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED');
  if (pred.disclaimer !== DISCLAIMER) return fail('Predicate is missing the technical-evidence disclaimer');
  if (pred.verdict === 'BLOCKED' && !hasBlocking) return fail('Predicate verdict contradicts findings/coverage');
  if (pred.verdict === 'PASSED' && (hasBlocking || !Array.isArray(pred.filesAudited) || pred.filesAudited.length === 0 || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0) || pred.safeguardsMatrix.some((m) => m.status !== 'PASSED'))) return fail('Predicate verdict contradicts findings/coverage');
  return { verified: true, ok: true, status: 'verified', keyId: matchedKeyId, verdict: pred.verdict, safeguardsMatrix: pred.safeguardsMatrix, statement, reason: `Verified Ed25519 DSSE HIPAA safeguards audit (keyid=${matchedKeyId}, verdict=${pred.verdict})` };
}

function auditHipaaSafeguards(opts = {}) {
  const inspectedFiles = []; const findings = []; const evidence = []; const notChecked = []; const targets = [];
  let subjectName = 'hipaa-safeguards-audit';
  if (opts.dir) { subjectName = path.basename(path.resolve(opts.dir)) || subjectName; const disc = discoverEvidenceFiles(opts.dir); notChecked.push(...disc.notChecked); for (const f of disc.files) targets.push({ full: f.full, rel: f.rel, rootPrefix: disc.rootPrefix }); }
  for (const fp of Array.isArray(opts.files) ? opts.files : []) { const resolved = path.resolve(fp); targets.push({ full: resolved, rel: toPosix(path.basename(resolved)), rootPrefix: null }); }
  if (!opts.dir && targets.length === 0) notChecked.push({ path: '.', reason: 'no-targets-provided' });
  const seen = new Set();
  for (const t of targets) {
    if (seen.has(t.full)) continue;
    seen.add(t.full);
    const r = readRegularFileNoFollow(t.full, MAX_EVIDENCE_BYTES, t.rootPrefix);
    if (!r.ok) { notChecked.push({ path: t.rel, reason: r.reason }); continue; }
    const parsed = t.rel.toLowerCase().endsWith('.json') ? parseJsonEvidence(r.content) : parseConfigEvidence(r.content);
    if (parsed.error || parsed.entries.length === 0) { notChecked.push({ path: t.rel, reason: parsed.error || 'no-config-entries' }); continue; }
    evaluateEntries(t.rel, parsed.entries, findings, evidence, opts.ledger);
    inspectedFiles.push({ path: t.rel, format: parsed.format, bytes: r.bytes, sha256: r.sha256, settings: parsed.entries.length });
  }
  inspectedFiles.sort((a, b) => cmpStr(a.path, b.path));
  notChecked.sort((a, b) => cmpStr(a.path, b.path) || cmpStr(a.reason, b.reason));
  findings.sort((a, b) => cmpStr(a.file, b.file) || (a.line - b.line) || cmpStr(a.ruleId, b.ruleId) || cmpStr(a.setting || '', b.setting || ''));
  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length; const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const safeguardsMatrix = buildSafeguardsMatrix(findings, evidence);
  const uncovered = safeguardsMatrix.filter((m) => m.status === 'NOT CHECKED').length;
  const partialReason = uncovered > 0 || notChecked.length > 0 ? `${uncovered} of ${safeguardsMatrix.length} safeguards NOT CHECKED, ${notChecked.length} file(s) not read` : null;
  const verdict = blocking > 0 ? 'BLOCKED' : (evidence.length === 0 && findings.length === 0 ? 'NOT CHECKED' : (advisory > 0 || partialReason ? 'ADVISORY' : 'PASSED'));
  const exitCode = verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0);
  const evidenceDigestSha256 = sha256Hex(canonicalJson({ files: inspectedFiles.map((f) => ({ path: f.path, sha256: f.sha256 })), notChecked }));
  const reportDigestSha256 = sha256Hex(canonicalJson({ verdict, evidenceDigestSha256, safeguardsMatrix, findings, notChecked }));
  const report = { schemaVersion: 1, disclaimer: DISCLAIMER, standard: '45 CFR 164.312', subjectName, verdict, exitCode, ...(partialReason && verdict !== 'NOT CHECKED' ? { partial: partialReason } : {}), evidence, evidenceDigestSha256, reportDigestSha256, counts: { blocking, advisory, notChecked: notChecked.length }, safeguardsMatrix, inspectedFiles, findings, notChecked };
  report.markdown = renderMarkdown(report);
  report.dsse = opts.privateKeyPem ? signHipaaAuditReport(report, opts.privateKeyPem, opts.keyId) : null;
  return report;
}

module.exports = { DISCLAIMER, HIPAA_SAFEGUARDS_PREDICATE_TYPE, SAFEGUARD_DEFS, auditHipaaSafeguards, toSarif, renderMarkdown, signHipaaAuditReport, verifyHipaaAuditEnvelope, readRegularFileNoFollow, atomicWriteNoFollow };
