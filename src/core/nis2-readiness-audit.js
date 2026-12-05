'use strict';

/** Offline EU NIS2 Directive (EU 2022/2555 Art. 20, Art. 21 & Art. 23) Readiness Auditor. */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDir } = require('./walk-excludes');
const { standingFor } = require('./rule-standing');
const { stripJsonc } = require('./jsonc');

const NIS2_PREDICATE_TYPE = 'https://gatetest.io/technical-evidence/nis2-readiness-audit/v1';
const DISCLAIMER = 'Technical evidence only. This is not an attestation, certification or assessment of legal or regulatory compliance.';
const NO_EVIDENCE_REASON = 'no evidence for this control found in the files read';
const MODULE_NAME = 'nis2Readiness';
const SCHEMA_VERSION = 'gatetest.nis2-readiness-audit.v1';
const DEFAULT_MAX_TRAINING_AGE_DAYS = 365;
const MS_PER_DAY = 86400000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WALK_DEPTH = 6;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const TLS_VER_RE = /(?:tls\s*v?)?(\d+)\.(\d+)/i;
const MANIFEST_NAME_LIST = Object.freeze(['nis2.json', 'nis2-policy.json', 'security-governance.json']);
const MANIFEST_BASENAMES = new Set(MANIFEST_NAME_LIST);
const SELF_DECLARED_NOTE = 'Manifest values are self-declared by the manifest author and were not verified against any system.';
const MANIFEST_SCHEMA_HELP = [
  `Manifest files looked for (JSON, comments allowed): ${MANIFEST_NAME_LIST.join(', ')}`,
  SELF_DECLARED_NOTE,
  'Manifest schema (an absent key leaves its control NOT CHECKED; a present key with a violating value is an ADVISORY finding):',
  '  entityType: "essential"|"important"',
  '  incidentReporting|csirtReporting|csirt: { earlyWarningHours, incidentNotificationHours, finalReportDays }',
  '    Art. 23(4): early warning within 24h of awareness, incident notification within 72h of awareness, final report within one month of the submission of the incident notification (not of awareness)',
  '  accessControl|access: { mfaRequired: bool, phishingResistantAdminMfa: bool }',
  '  supplyChain|supplyChainSecurity: { sbomRequired: bool, supplierAssessmentIntervalDays }',
  '  cryptography|crypto|cryptoPolicy: { minTlsVersion, encryptionAtRest: bool, keyRotationDays }',
  '  governance|management|boardGovernance: { lastManagementTrainingAt: ISO-8601 date }',
  'Limits other than the Art. 23(4) timelines (TLS 1.2, 365 days for supplier assessment, key rotation and training, phishing-resistant admin MFA) are this auditor\'s policy defaults, not numbers fixed by NIS2.',
].join('\n');

const NIS2_RULES = Object.freeze({
  'nis2-incident-24h-72h-sla-breach': Object.freeze({ id: 'nis2-incident-24h-72h-sla-breach', article: 'NIS2 Art. 23', defaultSeverity: 'BLOCKED', shortDescription: 'CSIRT incident reporting SLA missing or exceeds 24h/72h/30d limits' }),
  'nis2-mfa-not-enforced': Object.freeze({ id: 'nis2-mfa-not-enforced', article: 'NIS2 Art. 21(2)(j)', defaultSeverity: 'BLOCKED', shortDescription: 'Access-control policy fails to enforce MFA, or phishing-resistant admin MFA (a GateTest policy default)' }),
  'nis2-supply-chain-vetting-missing': Object.freeze({ id: 'nis2-supply-chain-vetting-missing', article: 'NIS2 Art. 21(2)(d)', defaultSeverity: 'BLOCKED', shortDescription: 'Supply-chain policy missing SBOM requirement or <=365d supplier risk assessment' }),
  'nis2-crypto-policy-incomplete': Object.freeze({ id: 'nis2-crypto-policy-incomplete', article: 'NIS2 Art. 21(2)(h)', defaultSeverity: 'BLOCKED', shortDescription: 'Cryptography policy missing TLS >= 1.2, encryption at rest, or <=365d key rotation (GateTest policy defaults)' }),
  'nis2-board-training-overdue': Object.freeze({ id: 'nis2-board-training-overdue', article: 'NIS2 Art. 20', defaultSeverity: 'ADVISORY', shortDescription: 'Management-body cybersecurity training date is missing or older than the 365-day policy default (Art. 20(2) says regular training)' }),
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isPosNum = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
const exitCodeForVerdict = (v) => ((v === 'PASSED' || v === 'ADVISORY') ? 0 : (v === 'BLOCKED' ? 1 : 2));
const safeEqualText = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length > 0 && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function readFileNoFollow(filePath, maxBytes = MAX_FILE_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'INVALID_PATH', reason: 'invalid file path' };
  const resolved = path.resolve(filePath.trim());
  let fd = null;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_FILE', reason: 'not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'TOO_LARGE', reason: `exceeds ${maxBytes} byte cap` };
    return { ok: true, buf: fs.readFileSync(fd), bytes: st.size, resolved };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, code: 'SYMLINK', reason: 'symlink refused via O_NOFOLLOW' };
    if (err && err.code === 'ENOENT') return { ok: false, code: 'ENOENT', reason: 'file not found' };
    return { ok: false, code: (err && err.code) || 'READ_ERR', reason: err ? (err.code || err.message) : 'read error' };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
  }
}

function atomicWriteNoFollow(targetPath, content) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) throw new Error('Invalid output path');
  const resolved = path.resolve(targetPath.trim());
  const parentDir = path.dirname(resolved);
  fs.mkdirSync(parentDir, { recursive: true });
  let probeFd = null; let refuse = null;
  try {
    probeFd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(probeFd).isFile()) refuse = `Refusing non-regular output target: ${resolved}`;
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) refuse = `Refusing symlink output target: ${resolved}`;
    else if (!err || err.code !== 'ENOENT') throw err;
  } finally { if (probeFd !== null) { try { fs.closeSync(probeFd); } catch (closeErr) { void closeErr; /* error-ok: probe close */ } } }
  if (refuse) throw new Error(refuse);
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const tmpPath = path.join(parentDir, `.gt-nis2-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
    for (let w = 0; w < buf.length;) w += fs.writeSync(fd, buf, w, buf.length - w);
    fs.fsyncSync(fd); fs.closeSync(fd); fd = null; fs.renameSync(tmpPath, resolved);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
    fs.rmSync(tmpPath, { force: true }); throw err;
  }
  return { path: resolved, bytes: buf.length, sha256: sha256Hex(buf) };
}

function discoverManifests(targetDir, notChecked) {
  if (typeof targetDir !== 'string' || !targetDir.trim() || targetDir.includes('\0')) { notChecked.push({ file: String(targetDir || ''), reason: 'invalid target directory path' }); return []; }
  const resolved = path.resolve(targetDir.trim());
  let rootFd = null;
  try {
    rootFd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(rootFd).isDirectory()) { notChecked.push({ file: resolved, reason: 'path is not a directory' }); return []; }
  } catch (err) {
    const code = (err && err.code) || 'unknown';
    notChecked.push({ file: resolved, reason: code === 'ELOOP' || code === 'EMLINK' ? 'symlink directory refused' : `directory unavailable: ${code}` });
    return [];
  } finally { if (rootFd !== null) { try { fs.closeSync(rootFd); } catch (closeErr) { void closeErr; /* error-ok: descriptor cleanup */ } } }
  const rootReal = fs.realpathSync(resolved);
  const files = [];
  const walk = (curDir, depth) => {
    if (depth > MAX_WALK_DEPTH) return;
    let entries;
    try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch (err) { notChecked.push({ file: path.relative(rootReal, curDir) || '.', reason: `unreadable directory: ${(err && err.code) || 'unknown'}` }); return; }
    entries.sort((a, b) => cmpStr(a.name, b.name));
    for (const ent of entries) {
      const full = path.join(curDir, ent.name);
      const rel = path.relative(rootReal, full).split(path.sep).join('/');
      if (ent.isSymbolicLink()) { if (MANIFEST_BASENAMES.has(ent.name) || ent.name === 'docs') notChecked.push({ file: rel, reason: 'symlink refused via O_NOFOLLOW' }); continue; }
      if (ent.isDirectory()) { if (!isExcludedDir(ent.name)) walk(full, depth + 1); }
      else if (ent.isFile() && MANIFEST_BASENAMES.has(ent.name)) {
        let realFile;
        try { realFile = fs.realpathSync(full); } catch (err) { notChecked.push({ file: rel, reason: `realpath failed: ${(err && err.code) || 'unknown'}` }); continue; }
        if (realFile !== rootReal && !realFile.startsWith(`${rootReal}${path.sep}`)) { notChecked.push({ file: rel, reason: 'canonical realpath escaped target directory' }); continue; }
        files.push({ full: realFile, rel });
      }
    }
  };
  walk(rootReal, 0);
  return files.sort((a, b) => cmpStr(a.rel, b.rel));
}

function section(doc, keys) {
  for (const k of keys) if (isPlainObj(doc[k])) return doc[k];
  return doc;
}

function parseTlsVersion(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val !== 'string') return null;
  const m = TLS_VER_RE.exec(val.trim());
  return m ? Number(`${m[1]}.${m[2]}`) : null;
}

/** BLOCKED only for a rule with proven standing in the rule-standing ledger (none today); otherwise ADVISORY. */
function severityFor(ruleId, ledger) {
  const stamp = standingFor(ruleId, MODULE_NAME, ledger ? { ledger } : {});
  return stamp && stamp.state === 'proven' ? 'BLOCKED' : 'ADVISORY';
}

function evaluateManifest(doc, relPath, opts, findings, evidence) {
  const push = (ruleId, message) => { const m = NIS2_RULES[ruleId]; findings.push({ ruleId, article: m.article, severity: m.defaultSeverity === 'BLOCKED' ? severityFor(ruleId, opts.ledger) : m.defaultSeverity, file: relPath, message }); };
  const ok = (ruleId, key, signal) => evidence.push({ ruleId, article: NIS2_RULES[ruleId].article, file: relPath, line: opts.lineOf(key), signal });
  const has = (o, k) => o[k] !== undefined;
  // An absent key is never a finding and never evidence: that control stays NOT CHECKED.

  const inc = section(doc, ['incidentReporting', 'csirtReporting', 'csirt']);
  const sla = []; let slaPresent = 0;
  for (const [k, max, label] of [['earlyWarningHours', 24, '24h'], ['incidentNotificationHours', 72, '72h'], ['finalReportDays', 30, '30d']]) {
    if (!has(inc, k)) continue;
    slaPresent += 1;
    if (!isPosNum(inc[k]) || inc[k] > max) sla.push(`${k}=${String(inc[k])} (>${label})`);
  }
  if (sla.length) push('nis2-incident-24h-72h-sla-breach', `CSIRT reporting targets do not meet the Art. 23(4) timelines: ${sla.join('; ')}`);
  else if (slaPresent === 3) ok('nis2-incident-24h-72h-sla-breach', 'earlyWarningHours', 'reporting targets within 24h / 72h / 30d');

  const ac = section(doc, ['accessControl', 'access']);
  const isEssential = String(doc.entityType || 'essential').trim().toLowerCase() !== 'important';
  const mfa = [];
  if (has(ac, 'mfaRequired') && ac.mfaRequired !== true) mfa.push('mfaRequired !== true');
  if (isEssential && has(ac, 'phishingResistantAdminMfa') && ac.phishingResistantAdminMfa !== true) mfa.push('phishingResistantAdminMfa !== true (essential entity; GateTest policy default)');
  if (mfa.length) push('nis2-mfa-not-enforced', `Access-control MFA incomplete: ${mfa.join('; ')}`);
  else if (ac.mfaRequired === true && (!isEssential || ac.phishingResistantAdminMfa === true)) ok('nis2-mfa-not-enforced', 'mfaRequired', 'MFA required');

  const sc = section(doc, ['supplyChain', 'supplyChainSecurity']);
  const scErr = [];
  if (has(sc, 'sbomRequired') && sc.sbomRequired !== true) scErr.push('sbomRequired !== true');
  if (has(sc, 'supplierAssessmentIntervalDays') && (!isPosNum(sc.supplierAssessmentIntervalDays) || sc.supplierAssessmentIntervalDays > 365)) scErr.push(`supplierAssessmentIntervalDays=${String(sc.supplierAssessmentIntervalDays)} (>365d)`);
  if (scErr.length) push('nis2-supply-chain-vetting-missing', `Supply-chain vetting incomplete: ${scErr.join('; ')}`);
  else if (sc.sbomRequired === true && has(sc, 'supplierAssessmentIntervalDays')) ok('nis2-supply-chain-vetting-missing', 'sbomRequired', 'SBOM required and supplier assessment within 365 days');

  const cr = section(doc, ['cryptography', 'crypto', 'cryptoPolicy']);
  const crErr = [];
  if (has(cr, 'minTlsVersion')) { const tlsVer = parseTlsVersion(cr.minTlsVersion); if (tlsVer === null || tlsVer < 1.2) crErr.push(`minTlsVersion=${String(cr.minTlsVersion)} (<1.2)`); }
  if (has(cr, 'encryptionAtRest') && cr.encryptionAtRest !== true) crErr.push('encryptionAtRest !== true');
  if (has(cr, 'keyRotationDays') && (!isPosNum(cr.keyRotationDays) || cr.keyRotationDays > 365)) crErr.push(`keyRotationDays=${String(cr.keyRotationDays)} (>365d)`);
  if (crErr.length) push('nis2-crypto-policy-incomplete', `Cryptography policy incomplete: ${crErr.join('; ')}`);
  else if (has(cr, 'minTlsVersion') && cr.encryptionAtRest === true && has(cr, 'keyRotationDays')) ok('nis2-crypto-policy-incomplete', 'minTlsVersion', 'TLS 1.2+, encryption at rest and key rotation within 365 days');

  const gov = section(doc, ['governance', 'management', 'boardGovernance']);
  if (has(gov, 'lastManagementTrainingAt')) {
    const trainingMs = typeof gov.lastManagementTrainingAt === 'string' && gov.lastManagementTrainingAt.trim() ? Date.parse(gov.lastManagementTrainingAt) : NaN;
    if (!Number.isFinite(trainingMs)) push('nis2-board-training-overdue', 'Management-body cybersecurity training date (lastManagementTrainingAt) is invalid');
    else {
      const ageDays = Math.floor((opts.nowMs - trainingMs) / MS_PER_DAY);
      if (ageDays > opts.maxTrainingAgeDays) push('nis2-board-training-overdue', `Management-body training is ${ageDays} day(s) old (exceeds the ${opts.maxTrainingAgeDays}-day policy default; Art. 20(2) says regular training)`);
      else ok('nis2-board-training-overdue', 'lastManagementTrainingAt', `management training ${ageDays} day(s) old`);
    }
  }
}

function auditNis2Readiness(targetDir, options = {}) {
  const nowMs = options.now != null ? Date.parse(String(options.now)) : Date.now();
  if (!Number.isFinite(nowMs)) throw new Error(`Invalid now timestamp: ${options.now}`);
  const maxTrainingAgeDays = options.maxTrainingAgeDays != null ? Number(options.maxTrainingAgeDays) : DEFAULT_MAX_TRAINING_AGE_DAYS;
  if (!isPosNum(maxTrainingAgeDays)) throw new Error(`Invalid maxTrainingAgeDays: ${options.maxTrainingAgeDays}`);

  const findings = []; const evidence = []; const notChecked = []; const manifests = [];
  const found = discoverManifests(targetDir, notChecked);
  if (found.length === 0 && notChecked.length === 0) notChecked.push({ file: '.', reason: `no NIS2 manifest found; looked for: ${MANIFEST_NAME_LIST.join(', ')}` });
  for (const item of found) {
    const read = readFileNoFollow(item.full, MAX_FILE_BYTES);
    if (!read.ok) { notChecked.push({ file: item.rel, reason: read.reason }); continue; }
    let parsed;
    const text = read.buf.toString('utf8');
    try { parsed = JSON.parse(text); } catch (err) {
      void err; /* error-ok: retried as JSONC */
      try { parsed = JSON.parse(stripJsonc(text)); } catch (err2) { notChecked.push({ file: item.rel, reason: `invalid JSON: ${err2.message}` }); continue; }
    }
    if (!isPlainObj(parsed)) { notChecked.push({ file: item.rel, reason: 'manifest root must be a JSON object' }); continue; }
    manifests.push({ file: item.rel, sha256: sha256Hex(read.buf), entityType: String(parsed.entityType || 'essential') });
    const rawLines = text.split(/\r?\n/);
    const lineOf = (key) => { const idx = rawLines.findIndex((l) => l.includes(`"${key}"`)); return idx === -1 ? 1 : idx + 1; };
    evaluateManifest(parsed, item.rel, { nowMs, maxTrainingAgeDays, ledger: options.ledger, lineOf }, findings, evidence);
  }
  findings.sort((a, b) => (a.severity === b.severity ? 0 : (a.severity === 'BLOCKED' ? -1 : 1)) || cmpStr(a.ruleId, b.ruleId) || cmpStr(a.file, b.file) || cmpStr(a.message, b.message));
  notChecked.sort((a, b) => cmpStr(a.file, b.file) || cmpStr(a.reason, b.reason));
  const blockingCount = findings.filter((f) => f.severity === 'BLOCKED').length;
  const advisoryCount = findings.filter((f) => f.severity === 'ADVISORY').length;
  const controls = Object.values(NIS2_RULES).map((r) => {
    const matched = findings.filter((f) => f.ruleId === r.id); const ev = evidence.filter((e) => e.ruleId === r.id);
    const status = matched.some((f) => f.severity === 'BLOCKED') ? 'BLOCKED' : (matched.length > 0 ? 'ADVISORY' : (ev.length > 0 ? 'PASSED' : 'NOT CHECKED'));
    const first = ev[0];
    return { ruleId: r.id, article: r.article, status, evidenceCount: ev.length, findingCount: matched.length, ...(status === 'NOT CHECKED' ? { reason: NO_EVIDENCE_REASON } : {}), ...(first && status === 'PASSED' ? { evidenceAt: `${first.file}:${first.line}` } : {}) };
  });
  const uncovered = controls.filter((c) => c.status === 'NOT CHECKED').length;
  const partialReason = uncovered > 0 || notChecked.length > 0 ? `${uncovered} of ${controls.length} controls NOT CHECKED, ${notChecked.length} file(s) not read` : null;
  const verdict = blockingCount > 0 ? 'BLOCKED' : (evidence.length === 0 && findings.length === 0 ? 'NOT CHECKED' : (advisoryCount > 0 || partialReason ? 'ADVISORY' : 'PASSED'));
  if (verdict === 'NOT CHECKED' && notChecked.length === 0) notChecked.push({ file: '.', reason: `no evidence for any control found in the manifests read; looked for: ${MANIFEST_NAME_LIST.join(', ')}` });
  const report = {
    schemaVersion: SCHEMA_VERSION, disclaimer: DISCLAIMER, ...(manifests.length > 0 ? { selfDeclaredNote: SELF_DECLARED_NOTE } : {}), directive: 'EU 2022/2555 (NIS2)', verdict, exitCode: exitCodeForVerdict(verdict), ...(partialReason && verdict !== 'NOT CHECKED' ? { partial: partialReason } : {}),
    evaluatedAt: new Date(nowMs).toISOString(), maxTrainingAgeDays,
    summary: { manifestsAudited: manifests.length, blockingCount, advisoryCount, notCheckedCount: notChecked.length },
    controls, evidence, manifests, findings, notChecked,
  };
  report.reportSha256 = sha256Hex(canonicalJson(report));
  return report;
}

function signNis2Envelope(report, privateKeyPem, keyId) {
  if (!isPlainObj(report)) throw new TypeError('report object is required');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const resolvedKeyId = keyId ? String(keyId) : keyIdForPublicKey(crypto.createPublicKey(privKey));
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'nis2-readiness-audit-report.json', digest: { sha256: sha256Hex(canonicalJson(report)) } }], predicateType: NIS2_PREDICATE_TYPE, predicate: report };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: resolvedKeyId, sig }] };
}

function verifyNis2Envelope(envelope, publicKeyPem, opts = {}) {
  const fail = (reason, status = 'INVALID', verdict = 'BLOCKED') => ({ ok: false, status, verdict, exitCode: exitCodeForVerdict(verdict), keyId: null, reason });
  if (!publicKeyPem) return fail('Trusted Ed25519 public key PEM is required', 'NOT_CHECKED', 'NOT CHECKED');
  if (!isPlainObj(envelope) || envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail('Invalid DSSE envelope or payloadType');
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Invalid DSSE base64 payload or missing signatures');
  let pubKey; let derivedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`);
    derivedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid Ed25519 public key PEM: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  let matchedKeyId = null;
  for (const entry of envelope.signatures) {
    if (!isPlainObj(entry)) continue;
    if (opts.expectedKeyId && !safeEqualText(entry.keyid, opts.expectedKeyId)) continue;
    if (!opts.expectedKeyId && typeof entry.keyid === 'string' && /^[0-9a-f]{64}$/.test(entry.keyid) && !safeEqualText(entry.keyid, derivedKeyId)) continue;
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pubKey, sigBuf)) { matchedKeyId = entry.keyid || derivedKeyId; break; } } catch (err) { return fail(`Ed25519 verification error: ${err.message}`); }
  }
  if (!matchedKeyId) return fail('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Decoded DSSE payload is not valid JSON: ${err.message}`); }
  if (!isPlainObj(statement) || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== NIS2_PREDICATE_TYPE) return fail('Invalid in-toto statement type or predicateType');
  const subDigest = statement.subject && statement.subject[0] && statement.subject[0].digest && statement.subject[0].digest.sha256;
  if (!safeEqualText(subDigest, sha256Hex(canonicalJson(statement.predicate)))) return fail('Subject SHA-256 digest does not match predicate');
  const report = statement.predicate;
  if (!isPlainObj(report) || report.disclaimer !== DISCLAIMER) return fail('Predicate is missing the technical-evidence disclaimer');
  const hasBlocking = Array.isArray(report.findings) && report.findings.some((f) => f && f.severity === 'BLOCKED');
  if (report.verdict === 'BLOCKED' && !hasBlocking) return fail('Predicate verdict contradicts findings/coverage');
  if (report.verdict === 'PASSED' && (hasBlocking || !Array.isArray(report.controls) || report.controls.some((c) => c.status !== 'PASSED') || (Array.isArray(report.notChecked) && report.notChecked.length > 0))) return fail('Predicate verdict contradicts findings/coverage');
  return { ok: true, status: 'VERIFIED', verdict: report.verdict, exitCode: 0, keyId: matchedKeyId, statement, report, reason: `Verified Ed25519 DSSE envelope (keyid=${matchedKeyId}, verdict=${report.verdict})` };
}

function renderMarkdown(report) {
  const s = report.summary || {};
  const lines = [
    '# GateTest EU NIS2 Directive Technical Evidence Report', '', `> ${DISCLAIMER}`, ...(report.selfDeclaredNote ? [`> ${report.selfDeclaredNote}`] : []), ...(report.partial ? [`> PARTIAL: ${report.partial}`] : []), '',
    `- **Verdict:** \`${report.verdict}\` | **Evaluated (UTC):** ${report.evaluatedAt} | **SHA-256:** \`${report.reportSha256 || 'none'}\``,
    `- **Audited:** ${s.manifestsAudited || 0} manifest(s) | **Findings:** ${s.blockingCount || 0} BLOCKED, ${s.advisoryCount || 0} ADVISORY, ${s.notCheckedCount || 0} NOT CHECKED`, '',
  ];
  lines.push('## Control evidence', ...(report.controls || []).map((c) => `- **${c.article}** (\`${c.ruleId}\`): \`${c.status}\` (evidence items: ${c.evidenceCount}, findings: ${c.findingCount})${c.evidenceAt ? ` evidence at \`${c.evidenceAt}\`` : ''}${c.reason ? ` - ${c.reason}` : ''}`), '');
  if (!report.findings || !report.findings.length) lines.push('_No NIS2 findings._');
  else lines.push('| Severity | Rule | Article | File | Detail |', '| --- | --- | --- | --- | --- |', ...report.findings.map((f) => `| \`${f.severity}\` | \`${f.ruleId}\` | ${f.article} | \`${f.file}\` | ${f.message} |`));
  if (report.notChecked && report.notChecked.length) lines.push('', '## Not Checked', '', ...report.notChecked.map((nc) => `- \`${nc.file}\`: ${nc.reason}`));
  return `${lines.join('\n')}\n`;
}

module.exports = { SELF_DECLARED_NOTE, DISCLAIMER, MANIFEST_SCHEMA_HELP, MANIFEST_NAME_LIST, NIS2_PREDICATE_TYPE, SCHEMA_VERSION, DEFAULT_MAX_TRAINING_AGE_DAYS, NIS2_RULES, auditNis2Readiness, signNis2Envelope, verifyNis2Envelope, renderMarkdown, readFileNoFollow, atomicWriteNoFollow, exitCodeForVerdict };
