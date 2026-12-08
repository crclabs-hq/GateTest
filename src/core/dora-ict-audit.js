'use strict';

/** Offline Zero-Egress EU DORA (Reg. 2022/2554) ICT Resilience, RTO/RPO SLA, Incident & Exit-Strategy Auditor (O_NOFOLLOW, Ed25519 DSSE v1). */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDir } = require('./walk-excludes');
const { standingFor } = require('./rule-standing');
const { stripJsonc } = require('./jsonc');

const DORA_PREDICATE_TYPE = 'https://gatetest.io/technical-evidence/dora-ict-audit/v1';
const DISCLAIMER = 'Technical evidence only. This is not an attestation, certification or assessment of legal or regulatory compliance.';
const NO_EVIDENCE_REASON = 'no evidence for this control found in the files read';
const MODULE_NAME = 'doraIct';
const DORA_CONTROLS = Object.freeze([
  Object.freeze({ ruleId: 'dora-rto-rpo-sla-breach', article: 'DORA Art. 11', title: 'Response and recovery: RTO/RPO targets' }),
  Object.freeze({ ruleId: 'dora-resilience-test-overdue', article: 'DORA Art. 24-26', title: 'Digital operational resilience testing (at least yearly, Art. 24(6))' }),
  Object.freeze({ ruleId: 'dora-incident-sla-noncompliant', article: 'DORA Art. 19', title: 'Reporting of major ICT-related incidents' }),
  Object.freeze({ ruleId: 'dora-thirdparty-no-exit-plan', article: 'DORA Art. 28(8) / 30(3)', title: 'ICT third-party risk: exit strategies and audit rights' }),
  Object.freeze({ ruleId: 'dora-audit-log-retention-short', article: 'DORA Art. 10/17', title: 'Detection and incident logging: log retention (heuristic)' }),
]);
const SELF_DECLARED_NOTE = 'Manifest values are self-declared by the manifest author and were not verified against any system.';
const MANIFEST_SCHEMA_HELP = [
  'Manifest files looked for (JSON, comments allowed): ' + 'dora.json, dora-policy.json, resilience.json, ict-providers.json',
  SELF_DECLARED_NOTE,
  'Manifest schema (all keys optional; an absent key leaves its control NOT CHECKED, a present key with a violating value is an ADVISORY finding):',
  '  services[]: { name, criticality: "critical"|"important"|other, rtoMinutes, rpoMinutes }   (or top-level rtoMinutes/rpoMinutes)',
  '  lastResilienceTestAt: ISO-8601 date   (or resilienceTesting.lastResilienceTestAt)',
  '  incidentReporting: { initialNotificationHours, intermediateReportHours, finalReportDays }',
  '  thirdPartyProviders[]: { name, criticality, exitStrategyDocumented: bool, contractualAuditRights: bool }',
  '  auditLog: { retentionDays }',
  'Limits are this auditor\'s policy defaults, not DORA figures: RTO 240 / RPO 60 minutes (critical), RTO 1440 (important), incident reports 4h / 72h / 30d, 365-day test and log windows.',
  'DORA Art. 11 requires response and recovery plans but sets no RTO/RPO numbers; Art. 19(4) defers incident-report time limits to the technical standards under Art. 20; exit strategies are Art. 28(8), audit rights Art. 30(3).',
].join('\n');
const DORA_MANIFEST_NAMES = Object.freeze(['dora.json', 'dora-policy.json', 'resilience.json', 'ict-providers.json']);
const DORA_MANIFEST_SET = new Set(DORA_MANIFEST_NAMES);
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_WALK_DEPTH = 8;
const DEFAULT_MAX_TEST_AGE_DAYS = 365;
const MS_PER_DAY = 86_400_000;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const RDONLY_NF = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const WR_EXCL_NF = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);

const sha256Hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isNonNegNum = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const closeQuiet = (fd) => { if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; /* error-ok: descriptor cleanup */ } } };
const safeEqualText = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const decodeStrictBase64 = (b64) => { if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null; const buf = Buffer.from(b64, 'base64'); return buf.toString('base64') === b64 ? buf : null; };

/** Atomically read a regular file with O_RDONLY | O_NOFOLLOW and optional canonical root containment. */
function readRegularFileNoFollow(filePath, maxBytes = MAX_MANIFEST_BYTES, rootPrefix = null) {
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
  } catch (err) {
    const code = (err && err.code) || 'EIO';
    return { ok: false, code, reason: (code === 'ELOOP' || code === 'EMLINK') ? 'symlink-refused' : `read-error:${code}` };
  } finally { closeQuiet(fd); }
}

/** Atomically write a file via O_CREAT | O_EXCL | O_NOFOLLOW temp file + fsync + rename. */
function atomicWriteNoFollow(targetPath, content) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) return { ok: false, reason: 'Invalid output path' };
  const resolved = path.resolve(targetPath); const parentDir = path.dirname(resolved);
  let dirFd = null; let probeFd = null; let fd = null;
  try { fs.mkdirSync(parentDir, { recursive: true, mode: 0o755 }); dirFd = fs.openSync(parentDir, RDONLY_NF); if (!fs.fstatSync(dirFd).isDirectory()) return { ok: false, reason: `Parent is not a directory: ${parentDir}` }; }
  catch (err) { return { ok: false, reason: err && err.code === 'ELOOP' ? `Refused symlinked parent dir: ${parentDir}` : `Cannot access parent dir: ${err.message}` }; }
  finally { closeQuiet(dirFd); }
  try { probeFd = fs.openSync(resolved, RDONLY_NF); if (!fs.fstatSync(probeFd).isFile()) return { ok: false, reason: `Refused non-regular output file: ${resolved}` }; }
  catch (err) { if (err && err.code === 'ELOOP') return { ok: false, reason: `Refused symlinked output file: ${resolved}` }; if (!err || err.code !== 'ENOENT') return { ok: false, reason: `Cannot inspect output file: ${err.message}` }; }
  finally { closeQuiet(probeFd); }
  const tmpPath = `${resolved}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fd = fs.openSync(tmpPath, WR_EXCL_NF, 0o600);
    fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmpPath, resolved);
    return { ok: true, path: resolved };
  } catch (err) {
    closeQuiet(fd);
    try { fs.rmSync(tmpPath, { force: true }); } catch (rmErr) { void rmErr; /* error-ok: temp cleanup */ }
    return { ok: false, reason: `Failed atomic write: ${err.message}` };
  }
}

function discoverManifests(targetDir) {
  const files = []; const notChecked = [];
  if (typeof targetDir !== 'string' || !targetDir.trim() || targetDir.includes('\0')) return { ok: false, rootPrefix: null, files, notChecked: [{ path: '.', reason: 'invalid-target-dir' }] };
  let rootReal;
  try { rootReal = fs.realpathSync(path.resolve(targetDir)); if (!fs.statSync(rootReal).isDirectory()) return { ok: false, rootPrefix: null, files, notChecked: [{ path: '.', reason: 'target-not-directory' }] }; }
  catch (err) { return { ok: false, rootPrefix: null, files, notChecked: [{ path: '.', reason: `dir-unreadable:${(err && err.code) || 'EIO'}` }] }; }
  const rootPrefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  const walk = (dir, depth) => {
    if (depth > MAX_WALK_DEPTH) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpStr(a.name, b.name)); }
    catch (err) { notChecked.push({ path: toPosix(path.relative(rootReal, dir)) || '.', reason: `readdir-error:${(err && err.code) || 'EIO'}` }); return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name); const rel = toPosix(path.relative(rootReal, full));
      if (ent.isSymbolicLink()) { if (DORA_MANIFEST_SET.has(ent.name)) notChecked.push({ path: rel, reason: 'symlink-refused' }); continue; }
      if (ent.isDirectory()) {
        if (isExcludedDir(ent.name)) continue;
        let realDir;
        try { realDir = fs.realpathSync(full); } catch (err) { notChecked.push({ path: rel, reason: `dir-unreadable:${(err && err.code) || 'EIO'}` }); continue; }
        if (!realDir.startsWith(rootPrefix) || realDir !== full) { notChecked.push({ path: rel, reason: 'symlink-escape-refused' }); continue; }
        walk(full, depth + 1);
      } else if (ent.isFile() && DORA_MANIFEST_SET.has(ent.name)) files.push({ full, rel, basename: ent.name });
    }
  };
  walk(rootReal, 0);
  return { ok: true, rootPrefix, files, notChecked };
}

function parseNow(nowInput) {
  if (nowInput === undefined || nowInput === null || nowInput === '') { const d = new Date(); return { ok: true, ms: d.getTime(), iso: d.toISOString() }; }
  const d = nowInput instanceof Date ? nowInput : new Date(nowInput);
  return Number.isNaN(d.getTime()) ? { ok: false, reason: `invalid-now:${String(nowInput)}` } : { ok: true, ms: d.getTime(), iso: d.toISOString() };
}

/** BLOCKED only for a rule with proven standing in the rule-standing ledger (none today); otherwise ADVISORY. */
function severityFor(ruleId, ledger) {
  const stamp = standingFor(ruleId, MODULE_NAME, ledger ? { ledger } : {});
  return stamp && stamp.state === 'proven' ? 'BLOCKED' : 'ADVISORY';
}

function evaluateManifest(rel, basename, data, ctx, findings, evidence) {
  const push = (ruleId, severity, article, subject, message) => findings.push({ ruleId, severity: severity === 'BLOCKED' ? severityFor(ruleId, ctx.ledger) : severity, article, file: rel, subject, message });
  const ok = (ruleId, article, subject, key, signal) => evidence.push({ ruleId, article, file: rel, line: ctx.lineOf(key), subject, signal });
  // An absent key is never a finding and never evidence: that control stays NOT CHECKED.
  const providersRaw = data.thirdPartyProviders || data.ictProviders || data.providers;
  const servicesRaw = data.services || data.ictServices;
  const hasTopRtoRpo = data.rtoMinutes !== undefined || data.rpoMinutes !== undefined;
  const hasTopInc = data.initialNotificationHours !== undefined || data.intermediateReportHours !== undefined || data.finalReportDays !== undefined;
  const incSection = isPlainObj(data.incidentReporting) ? data.incidentReporting : (isPlainObj(data.majorIncidentReporting) ? data.majorIncidentReporting : (hasTopInc ? data : null));
  const testDateRaw = data.lastResilienceTestAt !== undefined ? data.lastResilienceTestAt : (isPlainObj(data.resilienceTesting) ? data.resilienceTesting.lastResilienceTestAt : undefined);
  const retentionRaw = isPlainObj(data.auditLog) && data.auditLog.retentionDays !== undefined ? data.auditLog.retentionDays
    : (isPlainObj(data.auditLogging) && data.auditLogging.retentionDays !== undefined ? data.auditLogging.retentionDays : data.retentionDays);

  const services = Array.isArray(servicesRaw) ? servicesRaw : (hasTopRtoRpo ? [{ name: data.serviceName || data.name || rel, criticality: data.criticality || data.tier || 'critical', rtoMinutes: data.rtoMinutes, rpoMinutes: data.rpoMinutes }] : []);
  for (const svc of services) {
    if (!isPlainObj(svc)) continue;
    const name = String(svc.name || svc.id || 'unnamed-service');
    const tier = String(svc.criticality || svc.tier || 'critical').trim().toLowerCase();
    const rtoSet = svc.rtoMinutes !== undefined; const rpoSet = svc.rpoMinutes !== undefined;
    const rtoOk = isNonNegNum(svc.rtoMinutes); const rpoOk = isNonNegNum(svc.rpoMinutes);
    if (tier === 'critical') {
      if ((rtoSet && !rtoOk) || (rpoSet && !rpoOk)) push('dora-rto-rpo-sla-breach', 'BLOCKED', 'DORA Art. 11', name, `Critical ICT service "${name}" has an invalid rtoMinutes/rpoMinutes value`);
      else if ((rtoOk && svc.rtoMinutes > 240) || (rpoOk && svc.rpoMinutes > 60)) push('dora-rto-rpo-sla-breach', 'BLOCKED', 'DORA Art. 11', name, `Critical ICT service "${name}" exceeds this auditor's policy defaults (rtoMinutes=${svc.rtoMinutes}, rpoMinutes=${svc.rpoMinutes}; defaults 240/60; DORA Art. 11 requires response and recovery plans but sets no RTO/RPO figures)`);
      else if (rtoOk && rpoOk) ok('dora-rto-rpo-sla-breach', 'DORA Art. 11', name, 'rtoMinutes', `critical service "${name}" declares RTO/RPO within the auditor's policy defaults`);
    } else if (tier === 'important') {
      if (rtoSet && !rtoOk) push('dora-rto-rpo-sla-breach', 'BLOCKED', 'DORA Art. 11', name, `Important ICT service "${name}" has an invalid rtoMinutes value`);
      else if (rtoOk && svc.rtoMinutes > 1440) push('dora-rto-rpo-sla-breach', 'BLOCKED', 'DORA Art. 11', name, `Important ICT service "${name}" exceeds this auditor's policy default (rtoMinutes=${svc.rtoMinutes}; default 1440; DORA Art. 11 sets no RTO figure)`);
      else if (rtoOk) ok('dora-rto-rpo-sla-breach', 'DORA Art. 11', name, 'rtoMinutes', `important service "${name}" declares an RTO within the auditor's policy default`);
    }
  }
  if (testDateRaw !== undefined) {
    const trimmed = typeof testDateRaw === 'string' ? testDateRaw.trim() : '';
    const parsedMs = trimmed && ISO_DATE_RE.test(trimmed) ? Date.parse(trimmed) : Number.NaN;
    if (Number.isNaN(parsedMs)) push('dora-resilience-test-overdue', 'BLOCKED', 'DORA Art. 24-26', rel, `Unparseable lastResilienceTestAt value "${String(testDateRaw)}"`);
    else if ((ctx.nowMs - parsedMs) / MS_PER_DAY > ctx.maxTestAgeDays) push('dora-resilience-test-overdue', 'BLOCKED', 'DORA Art. 24-26', rel, `Last resilience test "${trimmed}" is ${Math.floor((ctx.nowMs - parsedMs) / MS_PER_DAY)} days old (max ${ctx.maxTestAgeDays} days; Art. 24(6) expects testing at least yearly)`);
    else ok('dora-resilience-test-overdue', 'DORA Art. 24-26', rel, 'lastResilienceTestAt', `last resilience test ${trimmed} is within ${ctx.maxTestAgeDays} days`);
  }
  if (incSection) {
    const keys = [['initialNotificationHours', 4], ['intermediateReportHours', 72], ['finalReportDays', 30]];
    const breaches = []; let present = 0;
    for (const [k, max] of keys) {
      if (incSection[k] === undefined) continue;
      present += 1;
      if (!isNonNegNum(incSection[k]) || incSection[k] > max) breaches.push(`${k}=${String(incSection[k])} (default max ${max})`);
    }
    if (breaches.length > 0) push('dora-incident-sla-noncompliant', 'BLOCKED', 'DORA Art. 19', rel, `Incident reporting targets exceed this auditor's policy defaults of 4h / 72h / 30d (DORA Art. 19(4) defers the time limits to the technical standards under Art. 20): ${breaches.join(', ')}`);
    else if (present === keys.length) ok('dora-incident-sla-noncompliant', 'DORA Art. 19', rel, 'initialNotificationHours', 'incident reporting targets within the auditor\'s policy defaults of 4h / 72h / 30d');
  }
  if (Array.isArray(providersRaw)) {
    for (const p of providersRaw) {
      if (!isPlainObj(p) || String(p.criticality || p.tier || '').trim().toLowerCase() !== 'critical') continue;
      const name = String(p.name || p.id || 'unnamed-provider'); const missing = [];
      if (p.exitStrategyDocumented === false) missing.push('exitStrategyDocumented: true');
      if (p.contractualAuditRights === false) missing.push('contractualAuditRights: true');
      if (missing.length > 0) push('dora-thirdparty-no-exit-plan', 'BLOCKED', 'DORA Art. 28(8) / 30(3)', name, `Critical third-party ICT provider "${name}" declares ${missing.join(' and ')} as false`);
      else if (p.exitStrategyDocumented === true && p.contractualAuditRights === true) ok('dora-thirdparty-no-exit-plan', 'DORA Art. 28(8) / 30(3)', name, 'exitStrategyDocumented', `critical provider "${name}" declares an exit strategy and audit rights`);
    }
  }
  if (retentionRaw !== undefined) {
    if (!isNonNegNum(retentionRaw) || retentionRaw < 365) push('dora-audit-log-retention-short', 'ADVISORY', 'DORA Art. 10/17', rel, `Audit-log retentionDays is ${String(retentionRaw)} (365 days is a GateTest heuristic; DORA sets no log-retention number)`);
    else ok('dora-audit-log-retention-short', 'DORA Art. 10/17', rel, 'retentionDays', `audit-log retention ${retentionRaw} days`);
  }
}

function renderMarkdown(report) {
  const lines = [`# EU DORA ICT Operational-Resilience Technical Evidence Report: ${report.verdict}`, `> ${DISCLAIMER}`, ...(report.selfDeclaredNote ? [`> ${report.selfDeclaredNote}`] : []), ...(report.partial ? [`> PARTIAL: ${report.partial}`] : []), `- **Evaluated At:** \`${report.evaluatedAt}\` | **Max Test Age:** \`${report.maxTestAgeDays}d\` | **Manifests:** \`${report.manifests.length}\``, `- **Report SHA-256:** \`${report.reportDigestSha256}\``];
  lines.push('', '## Control evidence', ...report.controls.map((c) => `- **${c.article}** (${c.title}): \`${c.status}\` (evidence items: ${c.evidenceCount}, findings: ${c.findingCount})${c.evidenceAt ? ` evidence at \`${c.evidenceAt}\`` : ''}${c.reason ? ` - ${c.reason}` : ''}`));
  if (report.findings.length > 0) lines.push('', '## Findings', ...report.findings.map((f) => `- **[${f.severity}]** \`${f.ruleId}\` (${f.article}) \`${f.file}\`: ${f.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', ...report.notChecked.map((n) => `- \`${n.path}\` (${n.reason})`));
  return `${lines.join('\n')}\n`;
}

function signDoraEnvelope(report, privateKeyPem) {
  if (!isPlainObj(report) || !VALID_VERDICTS.has(report.verdict) || !SHA256_HEX_RE.test(String(report.reportDigestSha256 || ''))) throw new TypeError('Valid DORA audit report is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: report.subjectName || 'dora-ict-audit', digest: { sha256: report.manifestDigestSha256 } }], predicateType: DORA_PREDICATE_TYPE, predicate: { disclaimer: DISCLAIMER, selfDeclaredNote: report.selfDeclaredNote, verdict: report.verdict, exitCode: report.exitCode, evaluatedAt: report.evaluatedAt, maxTestAgeDays: report.maxTestAgeDays, manifestDigestSha256: report.manifestDigestSha256, reportDigestSha256: report.reportDigestSha256, manifests: report.manifests, controls: report.controls, findings: report.findings, notChecked: report.notChecked } }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDoraEnvelope(envelope, publicKeyPem) {
  const fail = (reason, status = 'invalid') => ({ ok: false, verified: false, status, reason });
  if (!isPlainObj(envelope) || envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail('Invalid DSSE v1 envelope');
  if (!publicKeyPem) return fail('Ed25519 public key PEM is required', 'not-checked');
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or invalid canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope has no signatures');
  let pubKey; let expectedKeyId;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`, 'not-checked'); expectedKeyId = keyIdForPublicKey(pubKey); }
  catch (err) { return fail(`Invalid public key PEM: ${err.message}`, 'not-checked'); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  let matchedKeyId = null;
  for (const s of envelope.signatures) {
    if (!isPlainObj(s) || (typeof s.keyid === 'string' && s.keyid.trim() && !safeEqualText(s.keyid.trim(), expectedKeyId))) continue;
    const sigBuf = decodeStrictBase64(s.sig);
    if (sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf)) { matchedKeyId = expectedKeyId; break; }
  }
  if (!matchedKeyId) return fail('Ed25519 DSSE signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!isPlainObj(statement) || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== DORA_PREDICATE_TYPE) return fail('Unexpected in-toto statement or predicateType');
  const pred = statement.predicate;
  if (!isPlainObj(pred) || !VALID_VERDICTS.has(pred.verdict) || !SHA256_HEX_RE.test(String(pred.manifestDigestSha256 || ''))) return fail('Invalid DORA predicate');
  if (!safeEqualText(pred.reportDigestSha256, sha256Hex(canonicalJson({ verdict: pred.verdict, manifestDigestSha256: pred.manifestDigestSha256, findings: pred.findings, notChecked: pred.notChecked })))) return fail('Predicate reportDigestSha256 mismatch');
  const hasBlockingFinding = Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED');
  if (pred.disclaimer !== DISCLAIMER) return fail('Predicate is missing the technical-evidence disclaimer');
  if (pred.verdict === 'BLOCKED' && !hasBlockingFinding) return fail('Predicate verdict contradicts findings/coverage');
  if (pred.verdict === 'PASSED' && (!Array.isArray(pred.controls) || pred.controls.some((c) => c.status !== 'PASSED'))) return fail('Predicate verdict contradicts findings/coverage');
  if (pred.verdict === 'PASSED' && ((Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED')) || !Array.isArray(pred.manifests) || pred.manifests.length === 0 || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0))) return fail('Predicate verdict contradicts findings/coverage');
  return { ok: true, verified: true, status: 'verified', keyId: matchedKeyId, verdict: pred.verdict, statement, reason: `Verified Ed25519 DSSE DORA audit (keyid=${matchedKeyId}, verdict=${pred.verdict})` };
}

function auditDoraResilience(targetDir, options = {}) {
  const opts = isPlainObj(options) ? options : {};
  const maxTestAgeDays = opts.maxTestAgeDays === undefined ? DEFAULT_MAX_TEST_AGE_DAYS : Number(opts.maxTestAgeDays);
  const nowRes = parseNow(opts.now);
  const manifests = []; const findings = []; const evidence = []; const notChecked = [];
  const subjectName = typeof targetDir === 'string' && targetDir.trim() ? (path.basename(path.resolve(targetDir)) || 'dora-ict-audit') : 'dora-ict-audit';
  if (!nowRes.ok) notChecked.push({ path: '.', reason: nowRes.reason });
  if (!Number.isFinite(maxTestAgeDays) || maxTestAgeDays <= 0) notChecked.push({ path: '.', reason: `invalid-max-test-age-days:${String(opts.maxTestAgeDays)}` });
  if (notChecked.length === 0) {
    const disc = discoverManifests(targetDir); notChecked.push(...disc.notChecked);
    for (const f of disc.files) {
      const r = readRegularFileNoFollow(f.full, opts.maxBytes || MAX_MANIFEST_BYTES, disc.rootPrefix);
      if (!r.ok) { notChecked.push({ path: f.rel, reason: r.reason }); continue; }
      let parsed;
      try { parsed = JSON.parse(r.content); } catch (err) {
        void err; /* error-ok: retried as JSONC */
        try { parsed = JSON.parse(stripJsonc(r.content)); } catch (err2) { notChecked.push({ path: f.rel, reason: `invalid-json:${err2.message}` }); continue; }
      }
      if (!isPlainObj(parsed)) { notChecked.push({ path: f.rel, reason: 'invalid-manifest-root' }); continue; }
      const rawLines = r.content.split(/\r?\n/);
      const lineOf = (key) => { const idx = rawLines.findIndex((l) => l.includes(`"${key}"`)); return idx === -1 ? 1 : idx + 1; };
      evaluateManifest(f.rel, f.basename, parsed, { nowMs: nowRes.ms, maxTestAgeDays, ledger: opts.ledger, lineOf }, findings, evidence);
      manifests.push({ path: f.rel, bytes: r.bytes, sha256: r.sha256 });
    }
    if (disc.ok && manifests.length === 0 && notChecked.length === 0) notChecked.push({ path: '.', reason: `no DORA manifest found; looked for: ${DORA_MANIFEST_NAMES.join(', ')}` });
  }
  manifests.sort((a, b) => cmpStr(a.path, b.path));
  notChecked.sort((a, b) => cmpStr(a.path, b.path) || cmpStr(a.reason, b.reason));
  findings.sort((a, b) => cmpStr(a.file, b.file) || cmpStr(a.ruleId, b.ruleId) || cmpStr(a.subject, b.subject) || cmpStr(a.message, b.message));
  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length; const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const controls = DORA_CONTROLS.map((c) => {
    const matched = findings.filter((f) => f.ruleId === c.ruleId); const ev = evidence.filter((e) => e.ruleId === c.ruleId);
    const status = matched.some((f) => f.severity === 'BLOCKED') ? 'BLOCKED' : (matched.length > 0 ? 'ADVISORY' : (ev.length > 0 ? 'PASSED' : 'NOT CHECKED'));
    const first = ev[0];
    return { ruleId: c.ruleId, article: c.article, title: c.title, status, evidenceCount: ev.length, findingCount: matched.length, ...(status === 'NOT CHECKED' ? { reason: NO_EVIDENCE_REASON } : {}), ...(first && status === 'PASSED' ? { evidenceAt: `${first.file}:${first.line}` } : {}) };
  });
  const uncovered = controls.filter((c) => c.status === 'NOT CHECKED').length;
  const partialReason = uncovered > 0 || notChecked.length > 0 ? `${uncovered} of ${controls.length} controls NOT CHECKED, ${notChecked.length} file(s) not read` : null;
  const verdict = blocking > 0 ? 'BLOCKED' : (evidence.length === 0 && findings.length === 0 ? 'NOT CHECKED' : (advisory > 0 || partialReason ? 'ADVISORY' : 'PASSED'));
  if (verdict === 'NOT CHECKED' && notChecked.length === 0) notChecked.push({ path: '.', reason: `no evidence for any control found in the manifests read; looked for: ${DORA_MANIFEST_NAMES.join(', ')}` });
  const exitCode = verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0);
  const manifestDigestSha256 = sha256Hex(canonicalJson({ manifests: manifests.map((m) => ({ path: m.path, sha256: m.sha256 })), notChecked }));
  const reportDigestSha256 = sha256Hex(canonicalJson({ verdict, manifestDigestSha256, findings, notChecked }));
  const report = { schema: DORA_PREDICATE_TYPE, schemaVersion: 1, disclaimer: DISCLAIMER, ...(manifests.length > 0 ? { selfDeclaredNote: SELF_DECLARED_NOTE } : {}), subjectName, verdict, exitCode, ...(partialReason && verdict !== 'NOT CHECKED' ? { partial: partialReason } : {}), controls, evidence, evaluatedAt: nowRes.ok ? nowRes.iso : null, maxTestAgeDays: Number.isFinite(maxTestAgeDays) ? maxTestAgeDays : DEFAULT_MAX_TEST_AGE_DAYS, manifestDigestSha256, reportDigestSha256, counts: { blocking, advisory, notChecked: notChecked.length }, manifests, findings, notChecked };
  report.markdown = renderMarkdown(report);
  report.dsse = opts.privateKeyPem ? signDoraEnvelope(report, opts.privateKeyPem) : null;
  return report;
}

module.exports = { SELF_DECLARED_NOTE, DISCLAIMER, MANIFEST_SCHEMA_HELP, DORA_CONTROLS, DORA_PREDICATE_TYPE, DORA_MANIFEST_NAMES, auditDoraResilience, signDoraEnvelope, verifyDoraEnvelope, renderMarkdown, readRegularFileNoFollow, atomicWriteNoFollow };
