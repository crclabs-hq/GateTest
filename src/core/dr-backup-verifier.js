'use strict';

/**
 * Sovereign Disaster-Recovery, Backup Encryption & Restore-Drill Evidence Verifier.
 * Zero-dependency offline verifier for SOC 2 A1.2 / ISO 27001 A.8.13 / HIPAA /
 * ransomware readiness: atomic O_NOFOLLOW I/O, four-state honesty, SHA-256 digests,
 * SARIF 2.1.0 + Markdown reports, and Ed25519 DSSE v1 + in-toto Statement v1 signing.
 */

const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDirAt, isAuditNonProdDir } = require('./walk-excludes');

const DR_BACKUP_PREDICATE_TYPE = 'https://gatetest.io/schemas/dr-backup-verification/v1';
const DEFAULT_MAX_DRILL_AGE_DAYS = 90, MIN_RETENTION_DAYS = 30, MAX_EVIDENCE_BYTES = 1024 * 1024, MS_PER_DAY = 86_400_000;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0, O_DIRECTORY = fs.constants.O_DIRECTORY || 0;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const POLICY_FILE_RE = /^(?:backup-policy|dr-policy)\.json$/i;
const DRILL_FILE_RE = /^(?:dr-drill|restore-drill).*\.json$/i;
const VERIFY_UNIT_RE = /verify.*\.service$/i;
const BACKUP_UNIT_RE = /backup.*\.service$/i;

const defRule = (id, name, severity, title, remediation) => Object.freeze({ id, name, severity, title, remediation });
const RULES = Object.freeze({
  'rollback-honesty:unencrypted-or-unverified-backup': defRule('rollback-honesty:unencrypted-or-unverified-backup', 'UnencryptedOrUnverifiedBackup', 'BLOCKED', 'Backup policy disables encryption, checksum verification, or off-site isolation', 'Enable encryption at rest, verifyChecksum: true, offsiteCopy: true, and keep backups off the primary host.'),
  'rollback-honesty:failed-or-missing-restore-drill': defRule('rollback-honesty:failed-or-missing-restore-drill', 'FailedOrMissingRestoreDrill', 'BLOCKED', 'Restore drill failed, lacked verification, or no restore-drill evidence exists for backup policy', 'Execute an isolated restore drill, verify restored data integrity, and commit signed dr-drill evidence.'),
  'rollback-honesty:stale-restore-drill': defRule('rollback-honesty:stale-restore-drill', 'StaleRestoreDrill', 'BLOCKED', 'Latest passing restore drill exceeds the maximum allowed freshness window', 'Run a fresh restore drill within the configured maxDrillAgeDays window (default 90 days).'),
  'rollback-honesty:rto-or-rpo-sla-breach': defRule('rollback-honesty:rto-or-rpo-sla-breach', 'RtoOrRpoSlaBreach', 'BLOCKED', 'Measured restore-drill RTO or RPO exceeds the configured recovery SLA target', 'Optimize restore automation or replication cadence so measured RTO/RPO stay within target SLA bounds.'),
  'rollback-honesty:missing-backup-immutability-lock': defRule('rollback-honesty:missing-backup-immutability-lock', 'MissingBackupImmutabilityLock', 'ADVISORY', 'Backup policy lacks WORM/Object-Lock immutability or retains backups for fewer than 30 days', 'Enable WORM/Object-Lock immutability (immutable: true) and set retentionDays >= 30 for ransomware resilience.'),
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const fail = (reason, status = 'invalid') => ({ ok: false, status, reason });
const makeFinding = (ruleId, file, message) => ({ ruleId, severity: RULES[ruleId].severity, file, line: 1, message, remediation: RULES[ruleId].remediation });
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isContained = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
const parseTimestampMs = (raw) => (typeof raw === 'string' && raw.trim() ? (Number.isFinite(Date.parse(raw)) ? Date.parse(raw) : null) : null);
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
};

function readTextSafe(filePath, opts = {}) {
  const maxBytes = opts.maxBytes || MAX_EVIDENCE_BYTES;
  let fd;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    const sym = err && (err.code === 'ELOOP' || err.code === 'EMLINK');
    return { ok: false, code: sym ? 'SYMLINK_REJECTED' : (err && err.code) || 'READ_ERROR', reason: sym ? 'Symlink rejected (O_NOFOLLOW)' : (err && err.message) || 'Unreadable file' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', reason: 'Target path is not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${maxBytes} byte limit` };
    if (opts.rootReal && !isContained(opts.rootReal, fs.realpathSync(filePath))) return { ok: false, code: 'PATH_ESCAPE', reason: 'Resolved path escapes root directory' };
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) { return { ok: false, code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable file' }; }
  finally { try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd cleanup */ } }
}

function writeTextAtomicNoFollow(destPath, text) {
  const resolved = path.resolve(String(destPath));
  let checkFd;
  try {
    checkFd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(checkFd).isFile()) { const e = new Error(`Refusing non-regular output path: ${resolved}`); e.code = 'EINVAL'; throw e; }
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) { const e = new Error(`Symlink refused by O_NOFOLLOW: ${resolved}`); e.code = 'ELOOP'; throw e; }
    if (!err || err.code !== 'ENOENT') throw err;
  } finally { if (checkFd !== undefined) { try { fs.closeSync(checkFd); } catch { /* error-ok: best-effort fd cleanup */ } } }
  const parent = path.dirname(resolved);
  fs.mkdirSync(parent, { recursive: true, mode: 0o755 });
  const tmp = path.join(fs.realpathSync(parent), `.gt-dr-audit-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
  try { fs.writeFileSync(fd, Buffer.from(String(text), 'utf8')); fs.fsyncSync(fd); }
  catch (err) {
    try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd cleanup */ }
    try { fs.unlinkSync(tmp); } catch { /* error-ok: best-effort tmp cleanup */ }
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmp, resolved);
  return resolved;
}

function openDirNoFollow(dirPath) {
  let fd;
  try { fd = fs.openSync(dirPath, fs.constants.O_RDONLY | O_NOFOLLOW | O_DIRECTORY); } catch (err) {
    const sym = err && (err.code === 'ELOOP' || err.code === 'EMLINK');
    return { ok: false, code: sym ? 'SYMLINK_REJECTED' : (err && err.code) || 'MISSING_ROOT', reason: sym ? 'Symlinked directory rejected (O_NOFOLLOW)' : (err && err.message) || 'Directory missing or unreadable' };
  }
  try { return fs.fstatSync(fd).isDirectory() ? { ok: true, realPath: fs.realpathSync(dirPath) } : { ok: false, code: 'ENOTDIR', reason: 'Target path is not a directory' }; }
  catch (err) { return { ok: false, code: (err && err.code) || 'MISSING_ROOT', reason: (err && err.message) || 'Directory unreadable' }; }
  finally { try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd cleanup */ } }
}

const classifyByName = (baseName) => (
  POLICY_FILE_RE.test(baseName) ? 'policy'
    : DRILL_FILE_RE.test(baseName) ? 'drill'
      : VERIFY_UNIT_RE.test(baseName) ? 'verify-unit'
        : BACKUP_UNIT_RE.test(baseName) ? 'backup-unit'
          : null
);
function classifyRecord(fileName, doc) {
  const byName = classifyByName(path.basename(fileName));
  if (byName) return byName;
  const k = String(doc.kind || doc.type || '').toLowerCase();
  if (k.includes('drill') || k.includes('restore') || 'outcome' in doc || 'restoredVerified' in doc || 'measuredRtoMinutes' in doc || 'measuredRpoMinutes' in doc) return 'drill';
  if (k.includes('policy') || k.includes('backup') || 'encrypted' in doc || 'encryption' in doc || 'verifyChecksum' in doc || 'offsiteCopy' in doc || 'immutable' in doc || 'retentionDays' in doc) return 'policy';
  return null;
}

function discoverDrEvidenceFiles(rootDir) {
  const rootOpen = openDirNoFollow(rootDir);
  if (!rootOpen.ok) return { ok: false, rootReal: null, entries: [], notChecked: [{ path: rootDir, code: rootOpen.code, reason: rootOpen.reason }] };
  const rootReal = rootOpen.realPath, entries = [], notChecked = [];
  const walk = (absDir, relSegs) => {
    let dirents;
    try { dirents = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch (err) { notChecked.push({ path: relSegs.join('/') || '.', code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable directory' }); return; }
    for (const d of dirents) {
      const nextAbs = path.join(absDir, d.name), nextRel = relSegs.length ? `${relSegs.join('/')}/${d.name}` : d.name, kind = classifyByName(d.name);
      if (d.isSymbolicLink()) { if (kind) entries.push({ absPath: nextAbs, relPath: nextRel, kind }); continue; }
      if (d.isDirectory()) {
        if (isExcludedDirAt(relSegs, d.name) || isAuditNonProdDir(relSegs, d.name)) continue;
        const sub = openDirNoFollow(nextAbs);
        if (!sub.ok || !isContained(rootReal, sub.realPath)) notChecked.push({ path: nextRel, code: sub.ok ? 'PATH_ESCAPE' : sub.code, reason: sub.ok ? 'Directory escapes root' : sub.reason });
        else walk(nextAbs, [...relSegs, d.name]);
        continue;
      }
      if (kind) entries.push({ absPath: nextAbs, relPath: nextRel, kind });
    }
  };
  walk(rootReal, []);
  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { ok: true, rootReal, entries, notChecked };
}

function evaluatePoliciesAndDrills(policies, drills, findings, opts) {
  let strictestRto = null, strictestRpo = null, effectiveMaxAge = opts.maxDrillAgeDays;
  for (const { path: file, doc } of policies) {
    if (isFiniteNum(doc.targetRtoMinutes)) strictestRto = strictestRto === null ? doc.targetRtoMinutes : Math.min(strictestRto, doc.targetRtoMinutes);
    if (isFiniteNum(doc.targetRpoMinutes)) strictestRpo = strictestRpo === null ? doc.targetRpoMinutes : Math.min(strictestRpo, doc.targetRpoMinutes);
    if (!opts.explicitMaxAge && isFiniteNum(doc.maxDrillAgeDays) && doc.maxDrillAgeDays > 0) effectiveMaxAge = Math.min(effectiveMaxAge, doc.maxDrillAgeDays);
    const enc = typeof doc.encryption === 'string' ? doc.encryption.trim().toLowerCase() : '', integrityIssues = [], immIssues = [];
    if (doc.encrypted === false || enc === 'none' || (doc.encrypted !== true && !enc)) integrityIssues.push('encryption at rest is disabled or unspecified');
    if (doc.verifyChecksum === false) integrityIssues.push('checksum verification is disabled (verifyChecksum=false)');
    if (doc.offsiteCopy === false || doc.sameHostAsPrimary === true || (doc.offsiteCopy !== true && doc.crossRegion !== true)) integrityIssues.push('lacks off-site/cross-region backup isolation');
    if (integrityIssues.length) findings.push(makeFinding('rollback-honesty:unencrypted-or-unverified-backup', file, `Backup policy failed integrity checks: ${integrityIssues.join('; ')}`));
    if (doc.immutable !== true) immIssues.push('WORM/Object-Lock immutability is not enabled (immutable: true)');
    if (!isFiniteNum(doc.retentionDays) || doc.retentionDays < MIN_RETENTION_DAYS) immIssues.push(`retentionDays (${doc.retentionDays ?? 'unset'}) is below ${MIN_RETENTION_DAYS} days`);
    if (immIssues.length) findings.push(makeFinding('rollback-honesty:missing-backup-immutability-lock', file, `Backup policy ransomware-resilience advisory: ${immIssues.join('; ')}`));
    if (drills.length === 0 && opts.requireDrill && doc.requireDrill !== false) findings.push(makeFinding('rollback-honesty:failed-or-missing-restore-drill', file, 'Backup policy has zero restore-drill evidence files'));
  }
  const passingDrills = [];
  for (const { path: file, doc } of drills) {
    if (String(doc.outcome || '').toLowerCase() !== 'passed' || doc.restoredVerified !== true) {
      findings.push(makeFinding('rollback-honesty:failed-or-missing-restore-drill', file, `Restore drill did not pass verification (outcome=${doc.outcome ?? 'unset'}, restoredVerified=${String(doc.restoredVerified)})`));
    } else passingDrills.push({ file, doc, tsMs: parseTimestampMs(doc.executedAt || doc.completedAt || doc.timestamp || doc.drillDate) });
    const targetRto = isFiniteNum(doc.targetRtoMinutes) ? doc.targetRtoMinutes : strictestRto, targetRpo = isFiniteNum(doc.targetRpoMinutes) ? doc.targetRpoMinutes : strictestRpo, breaches = [];
    if (isFiniteNum(doc.measuredRtoMinutes) && isFiniteNum(targetRto) && doc.measuredRtoMinutes > targetRto) breaches.push(`measured RTO ${doc.measuredRtoMinutes}m > target ${targetRto}m`);
    if (isFiniteNum(doc.measuredRpoMinutes) && isFiniteNum(targetRpo) && doc.measuredRpoMinutes > targetRpo) breaches.push(`measured RPO ${doc.measuredRpoMinutes}m > target ${targetRpo}m`);
    if (breaches.length) findings.push(makeFinding('rollback-honesty:rto-or-rpo-sla-breach', file, `Restore drill breached recovery SLA: ${breaches.join('; ')}`));
  }
  if (passingDrills.length > 0) {
    const dated = passingDrills.filter((d) => d.tsMs !== null).sort((a, b) => b.tsMs - a.tsMs || a.file.localeCompare(b.file));
    if (!dated.length) findings.push(makeFinding('rollback-honesty:stale-restore-drill', passingDrills[0].file, 'Passing restore drill is missing a valid ISO-8601 timestamp'));
    else {
      const latest = dated[0], ageDays = (opts.nowMs - latest.tsMs) / MS_PER_DAY;
      if (ageDays > effectiveMaxAge) findings.push(makeFinding('rollback-honesty:stale-restore-drill', latest.file, `Latest passing restore drill is ${ageDays.toFixed(1)} days old (limit: ${effectiveMaxAge} days)`));
    }
  }
  return effectiveMaxAge;
}

function auditDrBackupEvidence(opts = {}) {
  const nowIso = opts.now ? String(opts.now) : new Date().toISOString(), nowMs = parseTimestampMs(nowIso);
  if (nowMs === null) throw new Error(`Invalid --now ISO-8601 timestamp: ${opts.now}`);
  const explicitMaxAge = opts.maxDrillAgeDays !== undefined && opts.maxDrillAgeDays !== null;
  const maxDrillAgeDays = explicitMaxAge ? Number(opts.maxDrillAgeDays) : DEFAULT_MAX_DRILL_AGE_DAYS;
  if (!Number.isFinite(maxDrillAgeDays) || maxDrillAgeDays <= 0) throw new Error(`Invalid maxDrillAgeDays: ${opts.maxDrillAgeDays}`);
  const artifacts = [], policies = [], drills = [], backupUnits = [], verifyUnits = [], findings = [], notChecked = [], targets = [];
  let rootReal = null;
  if (opts.dir) {
    const disc = discoverDrEvidenceFiles(opts.dir);
    notChecked.push(...disc.notChecked);
    if (disc.ok) { rootReal = disc.rootReal; targets.push(...disc.entries); }
  }
  for (const f of Array.isArray(opts.files) ? opts.files : []) {
    const absPath = path.resolve(f);
    targets.push({ absPath, relPath: rootReal && isContained(rootReal, absPath) ? path.relative(rootReal, absPath).replace(/\\/g, '/') : path.basename(absPath), kind: classifyByName(path.basename(absPath)) });
  }
  for (const item of targets) {
    const read = readTextSafe(item.absPath, { rootReal: item.kind && rootReal && isContained(rootReal, item.absPath) ? rootReal : null });
    if (!read.ok) { notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    if (item.kind === 'backup-unit' || item.kind === 'verify-unit') {
      const hasExec = /^\s*ExecStart\s*=\s*\S+/m.test(read.content);
      artifacts.push({ path: item.relPath, kind: item.kind, sha256: read.sha256, bytes: read.bytes });
      (item.kind === 'backup-unit' ? backupUnits : verifyUnits).push({ path: item.relPath, hasExec });
      if (!hasExec) findings.push(makeFinding('rollback-honesty:unencrypted-or-unverified-backup', item.relPath, 'Backup/verify systemd unit is missing an ExecStart= command'));
      continue;
    }
    let doc;
    try { doc = JSON.parse(read.content); } catch (err) { notChecked.push({ path: item.relPath, code: 'INVALID_JSON', reason: `Malformed JSON: ${err.message}` }); continue; }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) { notChecked.push({ path: item.relPath, code: 'INVALID_SCHEMA', reason: 'Evidence file must be a JSON object' }); continue; }
    const kind = item.kind || classifyRecord(item.relPath, doc);
    if (!kind) { notChecked.push({ path: item.relPath, code: 'UNCLASSIFIED', reason: 'File is neither a backup/DR policy nor a restore-drill record' }); continue; }
    artifacts.push({ path: item.relPath, kind, sha256: read.sha256, bytes: read.bytes });
    (kind === 'policy' ? policies : drills).push({ path: item.relPath, doc });
  }
  const effectiveMaxAge = evaluatePoliciesAndDrills(policies, drills, findings, { nowMs, maxDrillAgeDays, explicitMaxAge, requireDrill: opts.requireDrill !== false });
  if (backupUnits.length > 0 && verifyUnits.length === 0 && drills.length === 0 && opts.requireDrill !== false) {
    findings.push(makeFinding('rollback-honesty:failed-or-missing-restore-drill', backupUnits[0].path, 'Backup systemd unit has no companion restore-verify unit or restore-drill JSON receipt'));
  } else if ((backupUnits.length > 0 || verifyUnits.length > 0) && policies.length === 0 && drills.length === 0) {
    findings.push(makeFinding('rollback-honesty:missing-backup-immutability-lock', (backupUnits[0] || verifyUnits[0]).path, 'Backup/verify systemd units discovered, but no backup-policy.json (immutability/retention) or timestamped JSON restore-drill receipt was committed'));
  }
  artifacts.sort((a, b) => a.path.localeCompare(b.path));
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.ruleId.localeCompare(b.ruleId) || a.message.localeCompare(b.message));
  notChecked.sort((a, b) => String(a.path).localeCompare(String(b.path)));
  const blockingCount = findings.filter((f) => f.severity === 'BLOCKED').length, advisoryCount = findings.filter((f) => f.severity === 'ADVISORY').length;
  let verdict = 'PASSED', reason = `Audited ${artifacts.length} DR evidence file(s) with 0 blocking and 0 advisory findings`;
  if (artifacts.length === 0 || (notChecked.length > 0 && blockingCount === 0)) {
    verdict = 'NOT CHECKED';
    reason = notChecked.length > 0 ? `Incomplete DR audit: ${notChecked.length} target(s) unreadable, invalid, or symlink-rejected` : 'No backup policy or restore-drill evidence files discovered';
  } else if (blockingCount > 0) { verdict = 'BLOCKED'; reason = `Detected ${blockingCount} blocking DR/backup readiness finding(s)`; }
  else if (advisoryCount > 0) { verdict = 'ADVISORY'; reason = `Detected ${advisoryCount} advisory ransomware-resilience finding(s)`; }
  const digest = sha256Hex(canonicalJson({ verdict, evaluatedAt: nowIso, maxDrillAgeDays: effectiveMaxAge, artifacts, findings, notChecked }));
  return {
    schemaVersion: '1.0.0', predicateType: DR_BACKUP_PREDICATE_TYPE, evaluatedAt: nowIso, maxDrillAgeDays: effectiveMaxAge,
    target: opts.dir ? path.basename(path.resolve(opts.dir)) : (targets[0] ? targets[0].relPath : 'dr-backup-evidence'),
    verdict, reason, digest, artifacts, findings, notChecked,
    summary: { policiesAudited: policies.length, drillsAudited: drills.length, backupUnitsAudited: backupUnits.length, verifyUnitsAudited: verifyUnits.length, artifactsAudited: artifacts.length, skippedCount: notChecked.length, blockingCount, advisoryCount, findingCount: findings.length },
  };
}

const toSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest DR Backup & Restore-Drill Verifier', informationUri: 'https://gatetest.io', rules: Object.values(RULES).map((r) => ({ id: r.id, name: r.name, shortDescription: { text: r.title }, help: { text: r.remediation }, defaultConfiguration: { level: r.severity === 'BLOCKED' ? 'error' : 'warning' } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.ruleId, level: f.severity === 'BLOCKED' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: Math.max(1, f.line || 1) } } }] })),
  }],
});

function renderMarkdown(report) {
  const lines = ['# GateTest DR Backup & Restore-Drill Report', '', `- **Verdict:** \`${report.verdict}\``, `- **Reason:** ${report.reason}`, `- **Evaluated At:** \`${report.evaluatedAt}\``, `- **Digest:** \`${report.digest}\``, `- **Evidence:** ${report.summary.policiesAudited} policy, ${report.summary.drillsAudited} drill(s), ${report.summary.skippedCount} skipped`, `- **Findings:** ${report.summary.blockingCount} blocking, ${report.summary.advisoryCount} advisory`, ''];
  if ((report.artifacts || []).length) lines.push('## Audited Artifacts', '', '| File | Kind | SHA-256 |', '| --- | --- | --- |', ...report.artifacts.map((a) => `| \`${a.path}\` | ${a.kind} | \`${a.sha256.slice(0, 16)}\` |`), '');
  if ((report.findings || []).length) lines.push('## Findings', '', '| Severity | Rule | File | Message |', '| --- | --- | --- | --- |', ...report.findings.map((f) => `| ${f.severity} | \`${f.ruleId}\` | \`${f.file}\` | ${f.message} |`), '');
  return lines.join('\n');
}

function signDrVerificationReport(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const subjects = (report.artifacts || []).length ? report.artifacts.map((a) => ({ name: a.path, digest: { sha256: a.sha256 } })) : [{ name: report.target || 'dr-backup-evidence', digest: { sha256: sha256Hex(canonicalJson(report)) } }];
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: subjects, predicateType: DR_BACKUP_PREDICATE_TYPE, predicate: report };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDrVerificationEnvelope(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('Invalid DSSE envelope');
  if (!publicKeyPem) return fail('No public key provided', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType: ${envelope.payloadType}`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('Malformed base64 DSSE payload');
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Missing DSSE signatures');
  let pubKey;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`); }
  catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.find((e) => {
    const sigBuf = e && decodeStrictBase64(e.sig);
    if (!sigBuf || sigBuf.length !== 64) return false;
    try { return crypto.verify(null, pae, pubKey, sigBuf); } catch { return false; /* error-ok: signature rejected */ }
  });
  if (!matched) return fail('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== DR_BACKUP_PREDICATE_TYPE) return fail('Statement type or predicateType mismatch');
  const report = statement.predicate;
  if (!report || typeof report.verdict !== 'string') return fail('Statement missing DR verification verdict');
  return { ok: true, status: 'verified', verdict: report.verdict, keyId: matched.keyid || keyIdForPublicKey(pubKey), statement, report };
}

module.exports = { DR_BACKUP_PREDICATE_TYPE, DEFAULT_MAX_DRILL_AGE_DAYS, RULES, readTextSafe, writeTextAtomicNoFollow, discoverDrEvidenceFiles, auditDrBackupEvidence, toSarif, renderMarkdown, signDrVerificationReport, verifyDrVerificationEnvelope };
