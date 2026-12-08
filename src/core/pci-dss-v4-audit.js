'use strict';

/**
 * Offline Zero-Egress PCI DSS v4.0.1 Payment-Security Technical Evidence Auditor.
 * Deterministic SHA-256 digests, O_NOFOLLOW symlink containment (no lstat-then-open race), four-state honesty,
 * pciRequirements[] mapping, SARIF 2.1.0, Markdown, Ed25519 DSSE v1 / in-toto Statement v1.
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

const PCI_DSS_V4_PREDICATE_TYPE = 'https://gatetest.io/technical-evidence/pci-dss-v4-audit/v1';
const DISCLAIMER = 'Technical evidence only. This is not an attestation, certification or assessment of legal or regulatory compliance.';
const NO_EVIDENCE_REASON = 'no evidence for this control found in the files read';
const MODULE_NAME = 'pciDssV4';
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const CANDIDATE_EXT_RE = /\.(?:json|ya?ml|toml|ini|conf|cfg|env|prisma|sql|[cm]?[jt]sx?|py|go|rb|java|tf|hcl|xml|html)$/i;
const KV_PAIR_RE = /(?:^|[,\s{;])["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?\s*[:=]\s*(true|false|-?\d+(?:\.\d+)?|"[^"\r\n]*"|'[^'\r\n]*'|[A-Za-z0-9._-]+)(?=$|[\s,;})])/gi;
const RDONLY_NF = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const WR_EXCL_NF = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);

const PCI_REQUIREMENTS = Object.freeze([
  Object.freeze({ requirement: 'Req.3', title: 'Protect Stored Account Data (No Post-Auth SAD Storage)', ruleId: 'pci-req-3-sad-stored-post-auth' }),
  Object.freeze({ requirement: 'Req.4', title: 'Protect Cardholder Data with Strong Cryptography During Transmission Over Open, Public Networks', ruleId: 'pci-req-4-weak-cde-transport' }),
  Object.freeze({ requirement: 'Req.6.4.3', title: 'Manage and Authorize All Payment Page Scripts', ruleId: 'pci-req-6-4-3-unverified-payment-script' }),
  Object.freeze({ requirement: 'Req.8', title: 'Identify Users and Authenticate Access to System Components', ruleId: 'pci-req-8-cde-mfa-disabled' }),
  Object.freeze({ requirement: 'Req.10', title: 'Log and Monitor All Access to System Components and Cardholder Data', ruleId: 'pci-req-10-audit-log-tamper-unprotected' }),
]);

const SAD_STORE_KEYS = new Set(['storecvv', 'savecvv', 'persistcvv', 'storecvc', 'savecvc', 'persistcvc', 'persisttrackdata', 'storetrackdata', 'savetrackdata', 'retainpinblock', 'storepinblock', 'savepinblock', 'persistsad', 'storesadpostauth', 'retainsadpostauth']);
const MIN_TLS_KEYS = new Set(['mintls', 'mintlsversion', 'tlsminversion', 'cdemintls']);
const WEAK_TLS_VALUES = new Set(['1', '1.0', '1.1', 'tls1', 'tls1.0', 'tls1.1', 'tlsv1', 'tlsv1.0', 'tlsv1.1', 'ssl2', 'ssl3', 'sslv2', 'sslv3']);
const CLEARTEXT_PAN_KEYS = new Set(['pancleartexttransit', 'allowcleartextpan', 'unencryptedpantransit']);
const CDE_TLS_ENABLED_KEYS = new Set(['cdetlsenabled', 'paymenttlsenabled']);
const SCRIPT_INTEGRITY_KEYS = new Set(['paymentscriptsri', 'checkoutcspenforced', 'req643inventory', 'paymentscriptinventory', 'paymentpagecspenforced', 'scriptintegrityenforced']);
const CDE_MFA_KEYS = new Set(['cdemfarequired', 'cdemfaenabled', 'admincdemfarequired']);
const WEAK_CRED_KEYS = new Set(['allowdefaultpasswords', 'allowvendordefaultpasswords', 'sharedcdecredentials', 'allowsharedcdeaccounts']);
const AUDIT_PROTECT_KEYS = new Set(['auditlogimmutable', 'logtamperdetection', 'auditlogappendonly', 'auditlogintegrity']);
const AUDIT_RETENTION_KEYS = new Set(['auditretentiondays', 'auditlogretentiondays', 'cdeauditretentiondays']);

const MODERN_TLS_RE = /^(?:tlsv?|v)?1[._][23]$/i;

const sha256Hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const normKey = (k) => String(k || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
const isCandidateFilename = (n) => CANDIDATE_EXT_RE.test(n) || n === '.env' || n.startsWith('.env.');
const closeQuiet = (fd) => { if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; /* error-ok: best-effort close */ } } };
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64'); return buf.toString('base64') === b64 ? buf : null;
};
const safeEqualText = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const asBool = (v) => (typeof v === 'boolean' ? v : (typeof v === 'string' ? (v.trim().toLowerCase() === 'true' ? true : (v.trim().toLowerCase() === 'false' ? false : null)) : null));
const asNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim()) ? Number(v.trim()) : null));

/** Atomically read a regular file with O_RDONLY | O_NOFOLLOW + fstatSync containment (a symlink fails the open with ELOOP; no check-then-act). */
function readRegularFileNoFollow(filePath, maxBytes = MAX_FILE_BYTES, rootPrefix = null) {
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
  } catch (err) { const code = (err && err.code) || 'EIO'; return { ok: false, code, reason: (code === 'ELOOP' || code === 'EMLINK') ? 'symlink-refused' : `read-error:${code}` }; }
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
  } catch (err) { closeQuiet(fd); try { fs.unlinkSync(tmpPath); } catch (e) { void e; /* error-ok: temp cleanup */ } return { ok: false, reason: `Atomic write failed: ${err.message}` }; }
}

/** BLOCKED only for a rule with proven standing in the rule-standing ledger (none today); otherwise ADVISORY. */
function severityFor(ruleId, ledger) {
  const stamp = standingFor(ruleId, MODULE_NAME, ledger ? { ledger } : {});
  return stamp && stamp.state === 'proven' ? 'BLOCKED' : 'ADVISORY';
}

/** A positive signal: the key is present with the compliant value. */
function evidenceForKeyValue(nk, value, b) {
  if (SAD_STORE_KEYS.has(nk)) return b === false ? ['Req.3', 'post-authorization SAD storage disabled'] : null;
  if (MIN_TLS_KEYS.has(nk)) return MODERN_TLS_RE.test(String(value ?? '').trim()) ? ['Req.4', 'minimum TLS 1.2 or higher'] : null;
  if (CLEARTEXT_PAN_KEYS.has(nk)) return b === false ? ['Req.4', 'cleartext PAN transmission disabled'] : null;
  if (CDE_TLS_ENABLED_KEYS.has(nk)) return b === true ? ['Req.4', 'TLS enabled for CDE payment traffic'] : null;
  if (SCRIPT_INTEGRITY_KEYS.has(nk)) return b === true ? ['Req.6.4.3', 'payment-script integrity/CSP/inventory enabled'] : null;
  if (CDE_MFA_KEYS.has(nk)) return b === true ? ['Req.8', 'MFA required for CDE access'] : null;
  if (WEAK_CRED_KEYS.has(nk)) return b === false ? ['Req.8', 'default/shared CDE credentials disallowed'] : null;
  if (AUDIT_PROTECT_KEYS.has(nk)) return b === true ? ['Req.10', 'audit-log immutability/tamper detection enabled'] : null;
  if (AUDIT_RETENTION_KEYS.has(nk)) { const days = asNum(value); return days !== null && days >= 365 ? ['Req.10', 'audit-log retention at least 365 days'] : null; }
  return null;
}

function evaluateKeyValue(relPath, rawKey, value, line, findings, evidence, ledger) {
  const nk = normKey(rawKey); const b = asBool(value);
  const good = evidenceForKeyValue(nk, value, b);
  if (good) evidence.push({ requirement: good[0], file: relPath, line: line > 0 ? line : 1, key: rawKey, signal: good[1] });
  const push = (requirement, ruleId, cwe, message) => findings.push({ ruleId, requirement, severity: severityFor(ruleId, ledger), cwe, file: relPath, line: line > 0 ? line : 1, key: rawKey, message });
  if (SAD_STORE_KEYS.has(nk) && b === true) push('Req.3', 'pci-req-3-sad-stored-post-auth', 'CWE-312', `PCI DSS v4.0.1 Req.3 violation: "${rawKey}" enables post-authorization storage of sensitive authentication data (SAD).`);
  else if (MIN_TLS_KEYS.has(nk) && WEAK_TLS_VALUES.has(String(value ?? '').trim().toLowerCase().replace(/^v/, ''))) push('Req.4', 'pci-req-4-weak-cde-transport', 'CWE-319', `PCI DSS v4.0.1 Req.4 violation: "${rawKey}" permits weak transport protocol "${value}" (minimum TLS 1.2 required).`);
  else if (CLEARTEXT_PAN_KEYS.has(nk) && b === true) push('Req.4', 'pci-req-4-weak-cde-transport', 'CWE-319', `PCI DSS v4.0.1 Req.4 violation: "${rawKey}" permits cleartext PAN transmission.`);
  else if (CDE_TLS_ENABLED_KEYS.has(nk) && b === false) push('Req.4', 'pci-req-4-weak-cde-transport', 'CWE-319', `PCI DSS v4.0.1 Req.4 violation: "${rawKey}" disables TLS protection for CDE payment traffic.`);
  else if (SCRIPT_INTEGRITY_KEYS.has(nk) && b === false) push('Req.6.4.3', 'pci-req-6-4-3-unverified-payment-script', 'CWE-353', `PCI DSS v4.0.1 Req.6.4.3 violation: "${rawKey}" disables client-side payment script integrity, CSP enforcement, or script inventory.`);
  else if (CDE_MFA_KEYS.has(nk) && b === false) push('Req.8', 'pci-req-8-cde-mfa-disabled', 'CWE-308', `PCI DSS v4.0.1 Req.8 violation: "${rawKey}" disables multi-factor authentication for CDE access.`);
  else if (WEAK_CRED_KEYS.has(nk) && b === true) push('Req.8', 'pci-req-8-cde-mfa-disabled', 'CWE-308', `PCI DSS v4.0.1 Req.8 violation: "${rawKey}" permits shared or vendor-default credentials in the CDE.`);
  else if (AUDIT_PROTECT_KEYS.has(nk) && b === false) push('Req.10', 'pci-req-10-audit-log-tamper-unprotected', 'CWE-778', `PCI DSS v4.0.1 Req.10 violation: "${rawKey}" disables immutable append-only audit logging or tamper detection.`);
  else if (AUDIT_RETENTION_KEYS.has(nk)) { const days = asNum(value); if (days !== null && days < 365) push('Req.10', 'pci-req-10-audit-log-tamper-unprotected', 'CWE-778', `PCI DSS v4.0.1 Req.10 violation: "${rawKey}" sets audit log retention to ${days} days (minimum 365 days required).`); }
}

function inspectJsonContent(relPath, content, findings, evidence, ledger) {
  let doc;
  try { doc = JSON.parse(content); } catch (err) {
    void err; /* error-ok: retried below as JSONC (tsconfig.json, .vscode/*.json) */
    try { doc = JSON.parse(stripJsonc(content)); } catch (err2) { return { error: `invalid-json:${err2.message}` }; }
  }
  if (!doc || typeof doc !== 'object') return { error: 'json-root-not-object' };
  const lines = content.split(/\r?\n/);
  const findKeyLine = (k) => { const idx = lines.findIndex((l) => l.includes(`"${k}"`)); return idx === -1 ? 1 : idx + 1; };
  const visit = (node) => {
    if (Array.isArray(node)) { for (const item of node) visit(item); return; }
    if (!node || typeof node !== 'object') return;
    for (const key of Object.keys(node).sort()) {
      const val = node[key];
      if (val && typeof val === 'object') visit(val);
      else evaluateKeyValue(relPath, key, val, findKeyLine(key), findings, evidence, ledger);
    }
  };
  visit(doc);
  return { format: 'json' };
}

function inspectTextContent(relPath, content, findings, evidence, ledger) {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || /^(?:\/\/|#|\/\*|\*|--|<!--)/.test(trimmed)) continue;
    const code = lines[i].replace(/(^|[^:])\/\/.*$/, '$1').replace(/\s+#.*$/, '');
    for (const m of code.matchAll(KV_PAIR_RE)) {
      let rawVal = m[2].trim();
      if ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))) rawVal = rawVal.slice(1, -1);
      evaluateKeyValue(relPath, m[1], rawVal, i + 1, findings, evidence, ledger);
    }
  }
  return { format: 'text' };
}

function discoverTargetFiles(rootDir) {
  const files = []; const notChecked = []; const resolved = path.resolve(rootDir); let fd = null;
  try {
    fd = fs.openSync(resolved, RDONLY_NF);
    if (!fs.fstatSync(fd).isDirectory()) return { ok: false, files, notChecked: [{ path: resolved, reason: 'not-a-directory' }] };
  } catch (err) { return { ok: false, files, notChecked: [{ path: resolved, reason: err && err.code === 'ELOOP' ? 'symlink-refused' : `dir-error:${(err && err.code) || 'EIO'}` }] }; }
  finally { closeQuiet(fd); }
  const realRoot = fs.realpathSync(resolved); const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const walk = (curDir, depth) => {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch (err) { notChecked.push({ path: toPosix(path.relative(realRoot, curDir) || '.'), reason: `readdir-error:${(err && err.code) || 'EIO'}` }); return; }
    entries.sort((a, b) => cmpStr(a.name, b.name));
    const ancestors = path.relative(realRoot, curDir).split(path.sep).filter(Boolean);
    for (const entry of entries) {
      const full = path.join(curDir, entry.name); const rel = toPosix(path.relative(realRoot, full));
      if (entry.isSymbolicLink()) { if (isCandidateFilename(entry.name)) notChecked.push({ path: rel, reason: 'symlink-refused' }); continue; }
      if (entry.isDirectory()) { if (!isExcludedDirAt(ancestors, entry.name)) walk(full, depth + 1); }
      else if (entry.isFile() && isCandidateFilename(entry.name)) files.push({ full, rel });
    }
  };
  walk(realRoot, 0);
  return { ok: true, realRoot, rootPrefix, files, notChecked };
}

function buildPciRequirements(findings, evidence) {
  return PCI_REQUIREMENTS.map((req) => {
    const matched = findings.filter((f) => f.requirement === req.requirement);
    const ev = evidence.filter((e) => e.requirement === req.requirement);
    const blockingCount = matched.filter((f) => f.severity === 'BLOCKED').length;
    const advisoryCount = matched.filter((f) => f.severity === 'ADVISORY').length;
    const status = blockingCount > 0 ? 'BLOCKED' : (advisoryCount > 0 ? 'ADVISORY' : (ev.length > 0 ? 'PASSED' : 'NOT CHECKED'));
    const first = ev[0];
    return { requirement: req.requirement, title: req.title, ruleId: req.ruleId, status, evidenceCount: ev.length, findingCount: matched.length, blockingCount, advisoryCount, ...(status === 'NOT CHECKED' ? { reason: NO_EVIDENCE_REASON } : {}), ...(first && status === 'PASSED' ? { evidenceAt: `${first.file}:${first.line}` } : {}) };
  });
}

function renderMarkdown(report) {
  const lines = [`# PCI DSS v4.0.1 Technical Evidence Report: ${report.verdict}`, `> ${DISCLAIMER}`, ...(report.partial ? [`> PARTIAL: ${report.partial}`] : []), `- Files audited: ${report.inspectedFiles.length} | Blocking: ${report.counts.blocking} | Advisory: ${report.counts.advisory} | Not checked: ${report.notChecked.length}`, `- Evidence SHA-256: \`${report.evidenceDigestSha256}\``, '', '## PCI DSS v4.0.1 requirement evidence', ...report.pciRequirements.map((r) => `- **${r.requirement}** (${r.status}, evidence items: ${r.evidenceCount}, findings: ${r.findingCount}) — ${r.title}${r.evidenceAt ? ` — evidence at \`${r.evidenceAt}\`` : ''}${r.reason ? ` — ${r.reason}` : ''}`)];
  if (report.findings.length > 0) lines.push('', '## Findings', ...report.findings.map((f) => `- **[${f.severity}]** \`${f.ruleId}\` (${f.requirement}, ${f.cwe}) — \`${f.file}:${f.line}\`: ${f.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', ...report.notChecked.map((nc) => `- \`${nc.path}\` (${nc.reason})`));
  return `${lines.join('\n')}\n`;
}

function toSarif(report) {
  const rulesById = new Map();
  const results = (report.findings || []).map((f) => {
    const level = f.severity === 'BLOCKED' ? 'error' : 'warning';
    if (!rulesById.has(f.ruleId)) rulesById.set(f.ruleId, { id: f.ruleId, shortDescription: { text: `PCI DSS v4.0.1 rule ${f.ruleId}` }, defaultConfiguration: { level }, properties: { requirement: f.requirement, cwe: f.cwe } });
    return { ruleId: f.ruleId, level, message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: toPosix(f.file) }, region: { startLine: f.line > 0 ? f.line : 1 } } }], properties: { severity: f.severity, requirement: f.requirement, cwe: f.cwe, key: f.key || null } };
  });
  return { $schema: SARIF_SCHEMA, version: '2.1.0', runs: [{ tool: { driver: { name: 'GateTest PCI DSS v4.0.1 Auditor', version: PKG_VERSION, informationUri: 'https://gatetest.io', rules: [...rulesById.entries()].sort((a, b) => cmpStr(a[0], b[0])).map(([, d]) => d) } }, results, properties: { disclaimer: DISCLAIMER, verdict: report.verdict, evidenceDigestSha256: report.evidenceDigestSha256, pciRequirements: report.pciRequirements, notCheckedCount: (report.notChecked || []).length } }] };
}

function signPciDssV4Report(report, privateKeyPem, keyId) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const derivedKeyId = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: report.subjectName || 'pci-dss-v4-audit', digest: { sha256: report.evidenceDigestSha256 } }], predicateType: PCI_DSS_V4_PREDICATE_TYPE, predicate: { disclaimer: DISCLAIMER, framework: 'PCI DSS v4.0.1', verdict: report.verdict, exitCode: report.exitCode, evidenceDigestSha256: report.evidenceDigestSha256, reportDigestSha256: report.reportDigestSha256, pciRequirements: report.pciRequirements, filesAudited: report.inspectedFiles, findings: report.findings, notChecked: report.notChecked } }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || derivedKeyId, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyPciDssV4Envelope(envelope, publicKeyPem, opts = {}) {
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
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PCI_DSS_V4_PREDICATE_TYPE) return fail('Unexpected in-toto statement or predicateType');
  const pred = statement.predicate;
  if (!pred || !VALID_VERDICTS.has(pred.verdict) || !SHA256_HEX_RE.test(String(pred.evidenceDigestSha256 || '')) || !Array.isArray(pred.pciRequirements)) return fail('Invalid PCI DSS v4.0.1 predicate');
  if (!safeEqualText(pred.reportDigestSha256, sha256Hex(canonicalJson({ verdict: pred.verdict, evidenceDigestSha256: pred.evidenceDigestSha256, pciRequirements: pred.pciRequirements, findings: pred.findings, notChecked: pred.notChecked })))) return fail('Predicate reportDigestSha256 mismatch');
  const hasBlocking = Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED');
  if (pred.disclaimer !== DISCLAIMER) return fail('Predicate is missing the technical-evidence disclaimer');
  if (pred.verdict === 'BLOCKED' && !hasBlocking) return fail('Predicate verdict contradicts findings/coverage');
  if (pred.verdict === 'PASSED' && (hasBlocking || !Array.isArray(pred.filesAudited) || pred.filesAudited.length === 0 || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0) || pred.pciRequirements.some((r) => r.status !== 'PASSED'))) return fail('Predicate verdict contradicts findings/coverage');
  return { verified: true, ok: true, status: 'verified', keyId: matchedKeyId, verdict: pred.verdict, pciRequirements: pred.pciRequirements, statement, reason: `Verified Ed25519 DSSE PCI DSS v4.0.1 audit (keyid=${matchedKeyId}, verdict=${pred.verdict})` };
}

function auditPciDssV4(opts = {}) {
  const inspectedFiles = []; const findings = []; const evidence = []; const notChecked = []; const targets = [];
  let subjectName = opts.subjectName || 'pci-dss-v4-audit';
  if (opts.dir) { if (!opts.subjectName) subjectName = path.basename(path.resolve(opts.dir)) || subjectName; const disc = discoverTargetFiles(opts.dir); notChecked.push(...disc.notChecked); for (const f of disc.files) targets.push({ full: f.full, rel: f.rel, rootPrefix: disc.rootPrefix }); }
  for (const fp of Array.isArray(opts.files) ? opts.files : []) { const resolved = path.resolve(fp); targets.push({ full: resolved, rel: toPosix(path.basename(resolved)), rootPrefix: null }); }
  if (!opts.dir && targets.length === 0) notChecked.push({ path: '.', reason: 'no-targets-provided' });
  const seen = new Set();
  for (const t of targets) {
    if (seen.has(t.full)) continue;
    seen.add(t.full);
    const r = readRegularFileNoFollow(t.full, MAX_FILE_BYTES, t.rootPrefix);
    if (!r.ok) { notChecked.push({ path: t.rel, reason: r.reason }); continue; }
    const res = t.rel.toLowerCase().endsWith('.json') ? inspectJsonContent(t.rel, r.content, findings, evidence, opts.ledger) : inspectTextContent(t.rel, r.content, findings, evidence, opts.ledger);
    if (res.error) { notChecked.push({ path: t.rel, reason: res.error }); continue; }
    inspectedFiles.push({ path: t.rel, format: res.format, bytes: r.bytes, sha256: r.sha256 });
  }
  inspectedFiles.sort((a, b) => cmpStr(a.path, b.path));
  notChecked.sort((a, b) => cmpStr(a.path, b.path) || cmpStr(a.reason, b.reason));
  findings.sort((a, b) => cmpStr(a.file, b.file) || (a.line - b.line) || cmpStr(a.ruleId, b.ruleId) || cmpStr(a.key || '', b.key || ''));
  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length; const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const pciRequirements = buildPciRequirements(findings, evidence);
  const uncovered = pciRequirements.filter((r) => r.status === 'NOT CHECKED').length;
  const partialReason = uncovered > 0 || notChecked.length > 0 ? `${uncovered} of ${pciRequirements.length} requirements NOT CHECKED, ${notChecked.length} file(s) not read` : null;
  const verdict = blocking > 0 ? 'BLOCKED' : (evidence.length === 0 && findings.length === 0 ? 'NOT CHECKED' : (advisory > 0 || partialReason ? 'ADVISORY' : 'PASSED'));
  const exitCode = verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0);
  const evidenceDigestSha256 = sha256Hex(canonicalJson({ files: inspectedFiles.map((f) => ({ path: f.path, sha256: f.sha256 })), notChecked }));
  const reportDigestSha256 = sha256Hex(canonicalJson({ verdict, evidenceDigestSha256, pciRequirements, findings, notChecked }));
  const report = { schemaVersion: 1, disclaimer: DISCLAIMER, framework: 'PCI DSS v4.0.1', subjectName, verdict, exitCode, ...(partialReason && verdict !== 'NOT CHECKED' ? { partial: partialReason } : {}), evidence, evidenceDigestSha256, reportDigestSha256, counts: { blocking, advisory, notChecked: notChecked.length }, pciRequirements, inspectedFiles, findings, notChecked };
  report.markdown = renderMarkdown(report);
  report.dsse = opts.privateKeyPem ? signPciDssV4Report(report, opts.privateKeyPem, opts.keyId) : null;
  return report;
}

module.exports = { DISCLAIMER, PCI_DSS_V4_PREDICATE_TYPE, PCI_REQUIREMENTS, auditPciDssV4, toSarif, renderMarkdown, signPciDssV4Report, verifyPciDssV4Envelope, readRegularFileNoFollow, atomicWriteNoFollow };
