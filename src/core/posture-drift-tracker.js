'use strict';

/** Offline Zero-Egress Sovereign Posture Drift, Regression & Remediation-SLA Tracker (O_NOFOLLOW, Ed25519 DSSE v1, in-toto Statement v1). */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDir } = require('./walk-excludes');

const DRIFT_PREDICATE_TYPE = 'https://gatetest.io/attestation/posture-drift/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024; const MAX_KEY_BYTES = 256 * 1024; const MS_PER_DAY = 86_400_000;
const DEFAULT_MAX_BLOCKER_AGE_DAYS = 7; const DEFAULT_MAX_ADVISORY_AGE_DAYS = 30;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const closeQuiet = (fd) => { try { fs.closeSync(fd); } catch (e) { void e; } };
const exitCodeForVerdict = (v) => ((v === 'PASSED' || v === 'ADVISORY') ? 0 : (v === 'BLOCKED' ? 1 : 2));
const escMd = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const normPath = (p) => String(p || '').trim().replace(/^file:\/\//i, '').replace(/\\/g, '/').replace(/^(\.\/)+/, '') || '<unknown>';
const isContained = (root, cand) => { const r = path.relative(root, cand); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const parseIsoMs = (v) => (typeof v === 'string' && v.trim() && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
const safeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length > 0 && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a.toLowerCase(), 'utf8'), Buffer.from(b.toLowerCase(), 'utf8'));
const decodeStrictB64 = (b64) => { if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null; const buf = Buffer.from(b64, 'base64'); return buf.toString('base64') === b64 ? buf : null; };
const normSev = (raw) => (['BLOCKED', 'ERROR', 'CRITICAL', 'HIGH'].includes(String(raw || '').trim().toUpperCase()) ? 'BLOCKED' : 'ADVISORY');

function readRegularFileNoFollow(filePath, maxBytes = MAX_SNAPSHOT_BYTES, rootReal = null) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'invalid-path', reason: 'Invalid file path' };
  const resolved = path.resolve(filePath.trim());
  if (rootReal) {
    let parentReal;
    try { parentReal = fs.realpathSync(path.dirname(resolved)); } catch (err) { return { ok: false, code: 'unreadable', reason: `Parent unavailable: ${err.code || err.message}` }; }
    if (!isContained(rootReal, parentReal)) return { ok: false, code: 'symlink-refused', reason: `Path escapes root: ${filePath}` };
  }
  let fd = null;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'not-regular-file', reason: `Not a regular file: ${filePath}` };
    if (st.size > maxBytes) return { ok: false, code: 'file-too-large', reason: `Exceeds ${maxBytes} byte cap: ${filePath}` };
    return { ok: true, buf: fs.readFileSync(fd), path: resolved };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, code: 'symlink-refused', reason: `Symlink refused via O_NOFOLLOW: ${filePath}` };
    if (err && err.code === 'ENOENT') return { ok: false, code: 'file-not-found', reason: `File not found: ${filePath}` };
    return { ok: false, code: 'unreadable', reason: `Cannot read ${filePath}: ${(err && (err.code || err.message)) || 'io-error'}` };
  } finally { if (fd !== null) closeQuiet(fd); }
}

function writeFileAtomicNoFollow(outPath, content) {
  if (typeof outPath !== 'string' || !outPath.trim() || outPath.includes('\0')) throw new Error('Invalid output file path');
  const resolved = path.resolve(outPath.trim());
  const dir = path.dirname(resolved); fs.mkdirSync(dir, { recursive: true });
  const dirStat = fs.lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error(`Symlink or non-directory parent refused: ${dir}`);
  const realDir = fs.realpathSync(dir); const target = path.join(realDir, path.basename(resolved));
  try { const st = fs.lstatSync(target); if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Symlink or non-regular output target refused: ${target}`); } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  const tmp = path.join(realDir, `.gt-drift-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`); let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmp, target); return target;
  } catch (err) { if (fd !== null) closeQuiet(fd); try { fs.rmSync(tmp, { force: true }); } catch (e) { void e; } throw err; }
}

function parsePublicKey(pem) {
  try {
    const pubKey = crypto.createPublicKey(pem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return { ok: false, reason: `Public key must be ed25519, got "${pubKey.asymmetricKeyType}"` };
    return { ok: true, pubKey, keyId: keyIdForPublicKey(pubKey) };
  } catch (err) { return { ok: false, reason: `Invalid Ed25519 public key: ${err.message}` }; }
}

function verifyDsseSig(envelope, parsedPub) {
  if (!envelope || typeof envelope !== 'object' || envelope.payloadType !== DSSE_PAYLOAD_TYPE) return { ok: false, reason: 'Invalid or unsupported DSSE payloadType' };
  const payloadBuf = decodeStrictB64(envelope.payload);
  if (!payloadBuf) return { ok: false, reason: 'DSSE payload is not valid canonical base64' };
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return { ok: false, reason: 'DSSE envelope has no signatures' };
  const pae = dssePae(envelope.payloadType, payloadBuf);
  for (const s of envelope.signatures) {
    if (!s || typeof s !== 'object') continue;
    if (typeof s.keyid === 'string' && s.keyid.trim() && !safeHexEqual(s.keyid.trim(), parsedPub.keyId)) continue;
    const sigBuf = decodeStrictB64(s.sig);
    if (sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, parsedPub.pubKey, sigBuf)) return { ok: true, keyId: parsedPub.keyId, payloadBuf };
  }
  return { ok: false, reason: 'Ed25519 DSSE PAE signature verification failed against trusted public key' };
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

function loadSnapshot(input, label, parsedPub, rootReal = null) {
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
    if (parsedPub) {
      const s = verifyDsseSig(raw, parsedPub);
      if (s.ok) { signatureStatus = 'verified'; signerKeyId = s.keyId; } else { signatureStatus = 'invalid'; signatureError = s.reason; }
    }
    const buf = decodeStrictB64(raw.payload);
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

function collectHistorySnapshots(historyDir, parsedPub) {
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
    const loaded = loadSnapshot(full, e.name, parsedPub, realDir);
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
  let parsedPub = null;
  if (pubPem) { const pk = parsePublicKey(pubPem); if (!pk.ok) return abort([{ path: opts.publicKeyPath || 'verify-pub', reason: pk.reason }]); parsedPub = pk; }

  let snapshots = []; const notChecked = [];
  if (opts.historyDir) { const col = collectHistorySnapshots(opts.historyDir, parsedPub); snapshots = col.snapshots; notChecked.push(...col.notChecked); }
  else if (opts.baseline !== undefined && opts.current !== undefined) {
    const b = loadSnapshot(opts.baseline, typeof opts.baseline === 'string' ? opts.baseline : 'baseline.json', parsedPub);
    const c = loadSnapshot(opts.current, typeof opts.current === 'string' ? opts.current : 'current.json', parsedPub);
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

function signDriftReport(report, privateKeyPem) {
  if (!report || typeof report !== 'object' || !VALID_VERDICTS.has(report.verdict) || !report.evidenceDigestSha256) throw new TypeError('Valid drift report is required for signing');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'sovereign-posture-drift', digest: { sha256: report.evidenceDigestSha256 } }], predicateType: DRIFT_PREDICATE_TYPE, predicate: report }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDriftEnvelope(envelope, publicKeyPem) {
  const parsedPub = parsePublicKey(publicKeyPem);
  if (!parsedPub.ok) return { ok: false, verified: false, configError: true, status: 'not-checked', reason: parsedPub.reason };
  const sigRes = verifyDsseSig(envelope, parsedPub);
  if (!sigRes.ok) return { ok: false, verified: false, status: 'invalid', reason: sigRes.reason };
  let st;
  try { st = JSON.parse(sigRes.payloadBuf.toString('utf8')); } catch (err) { return { ok: false, verified: false, status: 'invalid', reason: `Invalid statement JSON: ${err.message}` }; }
  if (!st || st._type !== IN_TOTO_STATEMENT_TYPE || st.predicateType !== DRIFT_PREDICATE_TYPE) return { ok: false, verified: false, status: 'invalid', reason: 'Unexpected in-toto statement or predicateType' };
  const pred = st.predicate;
  const subDigest = Array.isArray(st.subject) && st.subject[0] && st.subject[0].digest && st.subject[0].digest.sha256;
  if (!pred || !VALID_VERDICTS.has(pred.verdict) || !safeHexEqual(subDigest, pred.evidenceDigestSha256)) return { ok: false, verified: false, status: 'invalid', reason: 'Invalid drift predicate or subject digest mismatch' };
  if (pred.verdict === 'PASSED' && ((Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED')) || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0))) return { ok: false, verified: false, status: 'invalid', reason: 'Honesty violation in attested drift report' };
  return { ok: true, verified: true, status: 'verified', keyId: sigRes.keyId, verdict: pred.verdict, evidenceDigestSha256: pred.evidenceDigestSha256, statement: st, reason: `Ed25519 DSSE drift attestation verified (keyid=${sigRes.keyId}, verdict=${pred.verdict})` };
}

module.exports = { DRIFT_PREDICATE_TYPE, DEFAULT_MAX_BLOCKER_AGE_DAYS, DEFAULT_MAX_ADVISORY_AGE_DAYS, readRegularFileNoFollow, writeFileAtomicNoFollow, trackPostureDrift, renderDriftMarkdown, signDriftReport, verifyDriftEnvelope };
