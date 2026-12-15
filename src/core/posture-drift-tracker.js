'use strict';

/** Offline Zero-Egress Sovereign Posture Drift, Regression & Remediation-SLA Tracker (O_NOFOLLOW, Ed25519 DSSE v1, in-toto Statement v1). */
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, canonicalJson, sha256Hex, safeHexEqual, decodeStrictBase64, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');
const { isExcludedDir } = require('./walk-excludes');
const { readRegularFileNoFollow: readFileNoFollowCore } = require('./safe-fs');
const { writeFileAtomic } = require('./atomic-write');

const DRIFT_PREDICATE_TYPE = 'https://gatetest.io/attestation/posture-drift/v1';
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024; const MAX_KEY_BYTES = 256 * 1024; const MS_PER_DAY = 86_400_000;
const DEFAULT_MAX_BLOCKER_AGE_DAYS = 7; const DEFAULT_MAX_ADVISORY_AGE_DAYS = 30;
const KEY_PROBE_ERR_RE = /^(Invalid public key|Expected ed25519 public key)/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);

const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const exitCodeForVerdict = (v) => ((v === 'PASSED' || v === 'ADVISORY') ? 0 : (v === 'BLOCKED' ? 1 : 2));
const escMd = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const normPath = (p) => String(p || '').trim().replace(/^file:\/\//i, '').replace(/\\/g, '/').replace(/^(\.\/)+/, '') || '<unknown>';
const parseIsoMs = (v) => (typeof v === 'string' && v.trim() && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
const normSev = (raw) => (['BLOCKED', 'ERROR', 'CRITICAL', 'HIGH'].includes(String(raw || '').trim().toUpperCase()) ? 'BLOCKED' : 'ADVISORY');

const DRIFT_ERR_CODES = Object.freeze({ 'invalid-path': 'invalid-path', 'not-regular-file': 'not-regular-file', 'file-too-large': 'file-too-large', 'symlink-refused': 'symlink-refused', 'path-escape-refused': 'path-escape-refused', 'not-found': 'file-not-found' });
const readRegularFileNoFollow = (filePath, maxBytes = MAX_SNAPSHOT_BYTES, rootReal = null) => {
  const trimmed = typeof filePath === 'string' ? filePath.trim() : filePath;
  const r = readFileNoFollowCore(trimmed, maxBytes, rootReal);
  if (r.ok) return { ok: true, buf: r.buffer, path: path.resolve(trimmed) };
  const reason = r.reason === 'symlink-refused' ? `Symlink refused via O_NOFOLLOW: ${filePath}` : (r.reason === 'path-escape-refused' ? `Path escapes root: ${filePath}` : `${r.reason}: ${filePath}`);
  return { ok: false, code: DRIFT_ERR_CODES[r.reason] || 'unreadable', reason };
};

const writeFileAtomicNoFollow = (outPath, content) => writeFileAtomic(typeof outPath === 'string' ? outPath.trim() : outPath, content, { mode: 0o600, ensureDir: true, label: 'O_NOFOLLOW output' });

function validatePublicKeyPem(pem) {
  const res = verifyDsseStatement({ payloadType: DSSE_PAYLOAD_TYPE, payload: 'e30=', signatures: [{ keyid: '00', sig: 'AAAA' }] }, pem);
  return (res.status === 'not-checked' || KEY_PROBE_ERR_RE.test(res.reason || '')) ? { ok: false, reason: res.reason } : { ok: true };
}

function extractFindings(doc) {
  const byFp = new Map();
  const push = (ruleId, file, line, severity, message, firstSeenAt) => {
    const rid = String(ruleId || 'unknown-rule').trim() || 'unknown-rule';
    const normFile = normPath(file); const normLine = Number.isInteger(Number(line)) && Number(line) > 0 ? Number(line) : 0;
    const fp = `${rid}|${normFile}|${normLine}`;
    const item = { fingerprint: fp, ruleId: rid, file: normFile, line: normLine, severity: normSev(severity), message: String(message || '').trim(), firstSeenAt: parseIsoMs(firstSeenAt) !== null ? firstSeenAt : null };
    const prev = byFp.get(fp); if (!prev || (prev.severity !== 'BLOCKED' && item.severity === 'BLOCKED')) byFp.set(fp, item);
  };
  if (Array.isArray(doc.findings)) {
    for (const f of doc.findings) if (f && typeof f === 'object') push(f.ruleId || f.id || f.name, f.file || f.path, f.line || f.startLine, f.severity || f.level, f.message || f.title, f.firstSeenAt || f.openedAt || f.detectedAt);
  } else if (Array.isArray(doc.results)) {
    for (const mod of doc.results) for (const c of (mod && mod.checks) || []) if (c && !c.passed && !c.suppressed) push(c.ruleId || `${mod.module || 'module'}:${c.name || 'check'}`, c.file, c.line, c.severity, c.message, c.firstSeenAt);
  } else if (Array.isArray(doc.runs)) {
    for (const run of doc.runs) for (const r of (run && run.results) || []) {
      if (!r || typeof r !== 'object') continue;
      const loc = Array.isArray(r.locations) && r.locations[0] && r.locations[0].physicalLocation;
      push(r.ruleId, loc && loc.artifactLocation && loc.artifactLocation.uri, loc && loc.region && loc.region.startLine, r.level, r.message && r.message.text, r.properties && r.properties.firstSeenAt);
    }
  }
  return byFp;
}

function loadSnapshot(input, label, publicKeyPem, rootReal = null) {
  let raw = input;
  if (typeof input === 'string') {
    const r = readRegularFileNoFollow(input, MAX_SNAPSHOT_BYTES, rootReal);
    if (!r.ok) return { ok: false, path: label, reason: `${r.code}: ${r.reason}` };
    try { raw = JSON.parse(r.buf.toString('utf8')); } catch (err) { return { ok: false, path: label, reason: `invalid-json: ${err.message}` }; }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, path: label, reason: 'invalid-snapshot: expected JSON object' };
  const isDsse = typeof raw.payloadType === 'string' && typeof raw.payload === 'string' && Array.isArray(raw.signatures);
  let doc = raw; let signatureStatus = isDsse ? 'unverified' : 'unsigned'; let signatureError = null; let signerKeyId = null;
  if (isDsse) {
    if (publicKeyPem) {
      const s = verifyDsseStatement(raw, publicKeyPem);
      if (s.ok) { signatureStatus = 'verified'; signerKeyId = s.keyId; } else { signatureStatus = 'invalid'; signatureError = s.reason; }
    }
    const buf = decodeStrictBase64(raw.payload);
    if (!buf) return signatureError ? { ok: true, label, name: path.basename(label), isDsse, signatureStatus, signatureError, signerKeyId, generatedAt: null, generatedAtMs: null, findingsMap: new Map() } : { ok: false, path: label, reason: 'invalid-dsse-payload: not canonical base64' };
    let dec;
    try { dec = JSON.parse(buf.toString('utf8')); } catch (err) {
      return signatureError ? { ok: true, label, name: path.basename(label), isDsse, signatureStatus, signatureError, signerKeyId, generatedAt: null, generatedAtMs: null, findingsMap: new Map() } : { ok: false, path: label, reason: `invalid-dsse-json: ${err.message}` };
    }
    doc = (dec && dec._type === IN_TOTO_STATEMENT_TYPE && dec.predicate && typeof dec.predicate === 'object') ? dec.predicate : dec;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, path: label, reason: 'invalid-snapshot: payload is not a JSON object' };
  // Rule: unrecognised JSON never counts as a clean snapshot. An explicit findings list (even empty) or non-empty results/runs is required.
  const recognised = Array.isArray(doc.findings) || (Array.isArray(doc.results) && doc.results.length > 0) || (Array.isArray(doc.runs) && doc.runs.length > 0);
  if (!recognised) return { ok: false, path: label, reason: 'unrecognised-snapshot-shape: expected findings, results or runs' };
  const generatedAtMs = parseIsoMs(doc.generatedAt || doc.timestamp || doc.verifiedAt || (doc.provenance && doc.provenance.timestamp) || null);
  return { ok: true, label, name: path.basename(label), isDsse, signatureStatus, signatureError, signerKeyId, generatedAt: generatedAtMs !== null ? new Date(generatedAtMs).toISOString() : null, generatedAtMs, findingsMap: extractFindings(doc) };
}

function collectHistorySnapshots(historyDir, publicKeyPem) {
  const resolved = path.resolve(String(historyDir));
  let st;
  try { st = fs.lstatSync(resolved); } catch (err) { return { snapshots: [], notChecked: [{ path: historyDir, reason: `history-dir-unavailable: ${err.code || err.message}` }] }; }
  if (st.isSymbolicLink() || !st.isDirectory()) return { snapshots: [], notChecked: [{ path: historyDir, reason: st.isSymbolicLink() ? 'symlink-refused: history-dir is a symlink' : 'not-a-directory: history-dir must be a directory' }] };
  const realDir = fs.realpathSync(resolved);
  const snapshots = []; const notChecked = [];
  for (const e of fs.readdirSync(realDir, { withFileTypes: true }).sort((a, b) => cmpStr(a.name, b.name))) {
    if ((e.isDirectory() && isExcludedDir(e.name)) || !e.name.endsWith('.json')) continue;
    const full = path.join(realDir, e.name);
    if (e.isSymbolicLink()) { notChecked.push({ path: full, reason: `symlink-refused: ${e.name}` }); continue; }
    if (!e.isFile()) continue;
    const loaded = loadSnapshot(full, e.name, publicKeyPem, realDir);
    if (!loaded.ok) notChecked.push({ path: loaded.path, reason: loaded.reason }); else snapshots.push(loaded);
  }
  snapshots.sort((a, b) => (a.generatedAtMs !== null && b.generatedAtMs !== null && a.generatedAtMs !== b.generatedAtMs) ? (a.generatedAtMs - b.generatedAtMs) : (a.generatedAtMs !== null && b.generatedAtMs === null ? -1 : (a.generatedAtMs === null && b.generatedAtMs !== null ? 1 : cmpStr(a.name, b.name))));
  return { snapshots, notChecked };
}

const buildReport = (core, evaluatedAt) => ({ schema: DRIFT_PREDICATE_TYPE, ...core, evidenceDigestSha256: sha256Hex(canonicalJson(core)), exitCode: exitCodeForVerdict(core.verdict), evaluatedAt });

function trackPostureDrift(opts = {}) {
  const maxBlockerAgeDays = opts.maxBlockerAgeDays !== undefined ? Number(opts.maxBlockerAgeDays) : DEFAULT_MAX_BLOCKER_AGE_DAYS;
  const maxAdvisoryAgeDays = opts.maxAdvisoryAgeDays !== undefined ? Number(opts.maxAdvisoryAgeDays) : DEFAULT_MAX_ADVISORY_AGE_DAYS;
  const nowOptMs = opts.now !== undefined && opts.now !== null ? parseIsoMs(String(opts.now)) : null;
  const fallbackNow = nowOptMs !== null ? new Date(nowOptMs).toISOString() : new Date().toISOString();
  const abort = (notChecked) => buildReport({ verdict: 'NOT CHECKED', snapshots: [], baseline: null, current: null, policy: { maxBlockerAgeDays, maxAdvisoryAgeDays, now: fallbackNow }, summary: { snapshotsAnalyzed: 0, regressions: 0, remediations: 0, slaBreaches: 0, blockingFindings: 0, advisoryFindings: 0 }, regressions: [], remediations: [], slaBreaches: [], findings: [], notChecked }, fallbackNow);
  if (!Number.isFinite(maxBlockerAgeDays) || maxBlockerAgeDays < 0 || !Number.isFinite(maxAdvisoryAgeDays) || maxAdvisoryAgeDays < 0) return abort([{ path: 'policy', reason: 'invalid-sla-threshold: max age days must be non-negative' }]);
  if (opts.now !== undefined && opts.now !== null && nowOptMs === null) return abort([{ path: 'policy', reason: `invalid-now-timestamp: "${opts.now}"` }]);

  let pubPem = typeof opts.publicKeyPem === 'string' && opts.publicKeyPem.trim() ? opts.publicKeyPem : null;
  if (!pubPem && opts.publicKeyPath) {
    const kr = readRegularFileNoFollow(opts.publicKeyPath, MAX_KEY_BYTES);
    if (!kr.ok) return abort([{ path: opts.publicKeyPath, reason: `Cannot read verify-pub: ${kr.reason}` }]);
    pubPem = kr.buf.toString('utf8');
  }
  if (pubPem) {
    const pk = validatePublicKeyPem(pubPem);
    if (!pk.ok) return abort([{ path: opts.publicKeyPath || 'verify-pub', reason: pk.reason }]);
  }

  let snapshots = []; const notChecked = [];
  if (opts.historyDir) {
    const col = collectHistorySnapshots(opts.historyDir, pubPem);
    snapshots = col.snapshots; notChecked.push(...col.notChecked);
  } else if (opts.baseline !== undefined && opts.current !== undefined) {
    const b = loadSnapshot(opts.baseline, typeof opts.baseline === 'string' ? opts.baseline : 'baseline.json', pubPem);
    const c = loadSnapshot(opts.current, typeof opts.current === 'string' ? opts.current : 'current.json', pubPem);
    if (!b.ok) notChecked.push({ path: b.path, reason: b.reason });
    if (!c.ok) notChecked.push({ path: c.path, reason: c.reason });
    if (b.ok && c.ok) snapshots = [b, c];
  } else notChecked.push({ path: 'input', reason: 'Provide --baseline + --current or --history-dir' });
  if (notChecked.length) return abort(notChecked);
  if (snapshots.length < 2) return abort([{ path: opts.historyDir || 'snapshots', reason: `insufficient-snapshots: found ${snapshots.length}, need >= 2` }]);

  const baseline = snapshots[0]; const current = snapshots[snapshots.length - 1];
  const nowMs = nowOptMs !== null ? nowOptMs : (current.generatedAtMs !== null ? current.generatedAtMs : Date.now());
  const nowIso = new Date(nowMs).toISOString();
  const findings = []; const regressions = []; const remediations = []; const slaBreaches = [];
  for (const s of snapshots) if (s.signatureStatus === 'invalid') findings.push({ ruleId: 'drift-snapshot-signature-invalid', severity: 'BLOCKED', file: s.label, line: 1, fingerprint: `drift-snapshot-signature-invalid|${normPath(s.label)}|1`, message: `Snapshot "${s.name}" failed Ed25519 DSSE verification: ${s.signatureError}` });

  const activeFirstSeen = new Map();
  for (const snap of snapshots) {
    for (const [fp, item] of snap.findingsMap.entries()) {
      const prevMs = parseIsoMs(activeFirstSeen.get(fp)); const itemMs = parseIsoMs(item.firstSeenAt);
      if (!activeFirstSeen.has(fp)) activeFirstSeen.set(fp, item.firstSeenAt || snap.generatedAt || null);
      else if (itemMs !== null && (prevMs === null || itemMs < prevMs)) activeFirstSeen.set(fp, item.firstSeenAt);
    }
    for (const fp of [...activeFirstSeen.keys()]) if (!snap.findingsMap.has(fp)) activeFirstSeen.delete(fp);
  }
  for (const [fp, cur] of current.findingsMap.entries()) {
    const base = baseline.findingsMap.get(fp);
    if (!base) {
      regressions.push({ fingerprint: fp, ruleId: cur.ruleId, file: cur.file, line: cur.line, severity: cur.severity, previousSeverity: null, kind: 'new', message: cur.message });
      findings.push({ ruleId: cur.severity === 'BLOCKED' ? 'drift-new-blocking-regression' : 'drift-new-advisory-regression', severity: cur.severity, file: cur.file, line: cur.line, fingerprint: fp, message: `New ${cur.severity} regression: ${cur.ruleId} at ${cur.file}:${cur.line}` });
    } else if (base.severity === 'ADVISORY' && cur.severity === 'BLOCKED') {
      regressions.push({ fingerprint: fp, ruleId: cur.ruleId, file: cur.file, line: cur.line, severity: 'BLOCKED', previousSeverity: 'ADVISORY', kind: 'severity-escalation', message: cur.message });
      findings.push({ ruleId: 'drift-new-blocking-regression', severity: 'BLOCKED', file: cur.file, line: cur.line, fingerprint: fp, message: `Severity escalated ADVISORY -> BLOCKED: ${cur.ruleId} at ${cur.file}:${cur.line}` });
    }
    const firstSeenAt = activeFirstSeen.get(fp) || cur.firstSeenAt || (base ? baseline.generatedAt : current.generatedAt);
    const firstMs = parseIsoMs(firstSeenAt);
    if (base && firstMs !== null) {
      const ageDays = Number(((nowMs - firstMs) / MS_PER_DAY).toFixed(2));
      const limit = cur.severity === 'BLOCKED' ? maxBlockerAgeDays : maxAdvisoryAgeDays;
      if (ageDays > limit) {
        slaBreaches.push({ fingerprint: fp, ruleId: cur.ruleId, file: cur.file, line: cur.line, severity: cur.severity, firstSeenAt, ageDays, maxAgeDays: limit, breachDays: Number((ageDays - limit).toFixed(2)) });
        findings.push({ ruleId: cur.severity === 'BLOCKED' ? 'drift-blocker-sla-breach' : 'drift-advisory-sla-breach', severity: cur.severity, file: cur.file, line: cur.line, fingerprint: fp, message: `Persistent ${cur.severity} finding open ${ageDays}d (SLA ${limit}d): ${cur.ruleId} at ${cur.file}:${cur.line}` });
      }
    }
  }
  for (const [fp, base] of baseline.findingsMap.entries()) if (!current.findingsMap.has(fp)) remediations.push({ fingerprint: fp, ruleId: base.ruleId, file: base.file, line: base.line, severity: base.severity, message: base.message });
  regressions.sort((a, b) => cmpStr(a.fingerprint, b.fingerprint));
  remediations.sort((a, b) => cmpStr(a.fingerprint, b.fingerprint));
  slaBreaches.sort((a, b) => cmpStr(a.fingerprint, b.fingerprint));
  findings.sort((a, b) => cmpStr(a.ruleId, b.ruleId) || cmpStr(a.fingerprint, b.fingerprint));
  const blockingFindings = findings.filter((f) => f.severity === 'BLOCKED').length;
  const advisoryFindings = findings.filter((f) => f.severity === 'ADVISORY').length;
  const verdict = blockingFindings > 0 ? 'BLOCKED' : (advisoryFindings > 0 ? 'ADVISORY' : 'PASSED');
  const snapMeta = snapshots.map((s) => ({ name: s.name, generatedAt: s.generatedAt, isDsse: s.isDsse, signatureStatus: s.signatureStatus, signerKeyId: s.signerKeyId, findingCount: s.findingsMap.size }));
  return buildReport({ verdict, snapshots: snapMeta, baseline: snapMeta[0], current: snapMeta[snapMeta.length - 1], policy: { maxBlockerAgeDays, maxAdvisoryAgeDays, now: nowIso }, summary: { snapshotsAnalyzed: snapshots.length, regressions: regressions.length, remediations: remediations.length, slaBreaches: slaBreaches.length, blockingFindings, advisoryFindings }, regressions, remediations, slaBreaches, findings, notChecked: [] }, nowIso);
}

function renderDriftMarkdown(report) {
  const s = report.summary || {};
  const lines = [`# Sovereign Posture Drift Digest: ${report.verdict}`, `- **Snapshots Analyzed:** ${s.snapshotsAnalyzed || 0} (Baseline: \`${report.baseline ? report.baseline.name : 'none'}\` -> Current: \`${report.current ? report.current.name : 'none'}\`)`, `- **Summary:** ${s.regressions || 0} regression(s), ${s.remediations || 0} remediation(s), ${s.slaBreaches || 0} SLA breach(es) | Blocking: ${s.blockingFindings || 0}, Advisory: ${s.advisoryFindings || 0}`, `- **Evidence SHA-256:** \`${report.evidenceDigestSha256}\``];
  if (report.regressions && report.regressions.length) lines.push('', '## Regressions', ...report.regressions.map((r) => `- **[${r.severity}]** \`${escMd(r.fingerprint)}\` (${r.kind})`));
  if (report.slaBreaches && report.slaBreaches.length) lines.push('', '## Remediation SLA Breaches', ...report.slaBreaches.map((b) => `- **[${b.severity}]** \`${escMd(b.fingerprint)}\` open ${b.ageDays}d (limit ${b.maxAgeDays}d)`));
  if (report.remediations && report.remediations.length) lines.push('', '## Verified Remediations', ...report.remediations.map((r) => `- **[RESOLVED]** \`${escMd(r.fingerprint)}\``));
  if (report.findings && report.findings.length) lines.push('', '## Findings', ...report.findings.map((f) => `- **[${f.severity}]** \`${escMd(f.ruleId)}\`: ${escMd(f.message)}`));
  if (report.notChecked && report.notChecked.length) lines.push('', '## Not Checked', ...report.notChecked.map((n) => `- \`${escMd(n.path)}\`: ${escMd(n.reason)}`));
  return `${lines.join('\n')}\n`;
}

function signDriftReport(report, privateKeyPem, opts = {}) {
  if (!report || typeof report !== 'object' || !VALID_VERDICTS.has(report.verdict) || !report.evidenceDigestSha256) throw new TypeError('Valid drift report is required for signing');
  return signDsseStatement(report, privateKeyPem, {
    predicateType: DRIFT_PREDICATE_TYPE,
    keyId: opts && opts.keyId,
    buildSubjects: (r) => [{ name: 'sovereign-posture-drift', digest: { sha256: r.evidenceDigestSha256 } }],
    buildPredicate: (r) => r,
  });
}

function verifyDriftEnvelope(envelope, publicKeyPem) {
  const fail = (reason, status = 'invalid', extra = {}) => ({ ok: false, verified: false, ...extra, status, reason });
  if (!publicKeyPem) return fail('No Ed25519 public key provided', 'not-checked', { configError: true });
  const res = verifyDsseStatement(envelope, publicKeyPem, { predicateType: DRIFT_PREDICATE_TYPE });
  if (!res.ok) {
    const isCfg = res.status === 'not-checked' || KEY_PROBE_ERR_RE.test(res.reason || '');
    return fail(res.reason, isCfg ? 'not-checked' : 'invalid', isCfg ? { configError: true } : {});
  }
  const pred = res.predicate;
  const subDigest = res.statement.subject[0] && res.statement.subject[0].digest && res.statement.subject[0].digest.sha256;
  if (!VALID_VERDICTS.has(pred.verdict) || !safeHexEqual(subDigest, pred.evidenceDigestSha256)) return fail('Invalid drift predicate or subject digest mismatch');
  if (pred.verdict === 'PASSED' && ((Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED')) || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0))) return fail('Honesty violation in attested drift report');
  return { ok: true, verified: true, status: 'verified', keyId: res.keyId, verdict: pred.verdict, evidenceDigestSha256: pred.evidenceDigestSha256, statement: res.statement, reason: `Ed25519 DSSE drift attestation verified (keyid=${res.keyId}, verdict=${pred.verdict})` };
}

module.exports = { DRIFT_PREDICATE_TYPE, DEFAULT_MAX_BLOCKER_AGE_DAYS, DEFAULT_MAX_ADVISORY_AGE_DAYS, readRegularFileNoFollow, writeFileAtomicNoFollow, trackPostureDrift, renderDriftMarkdown, signDriftReport, verifyDriftEnvelope };
