'use strict';

/**
 * Continuous-Monitoring Compliance Trend & Drift Comparator (SOC2 Type II / ISO-27001 / EU CRA).
 * Computes deterministic posture deltas across chronological snapshots, enforces four-state
 * honesty, refuses symlinks via O_NOFOLLOW, and optionally signs/verifies Ed25519 DSSE v1.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const TREND_PREDICATE_TYPE = 'https://gatetest.io/attestations/compliance-trend-report/v1';
const VALID_VERDICTS = Object.freeze(new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']));
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const toNonNegInt = (v, fb = null) => (v === undefined || v === null || v === '' ? fb : (!Number.isFinite(Number(v)) || Number(v) < 0 ? Number.NaN : Math.trunc(Number(v))));

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8'); const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function normalizeVerdict(raw, fallback = 'NOT CHECKED') {
  const s = String(raw || '').trim().toUpperCase();
  if (s === 'PASSED' || s === 'PASS') return 'PASSED';
  if (s === 'BLOCKED' || s === 'FAILED' || s === 'FAIL') return 'BLOCKED';
  if (s === 'ADVISORY' || s === 'WARNING' || s === 'WARN') return 'ADVISORY';
  return (s === 'NOT CHECKED' || s === 'NOT_CHECKED' || s === 'INCOMPLETE' || s === 'PARTIAL') ? 'NOT CHECKED' : fallback;
}

function normalizeRuleCounts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const k of Object.keys(raw).sort()) { const n = toNonNegInt(raw[k], null); if (n !== null && !Number.isNaN(n) && n > 0) out[k] = n; }
  return out;
}

function normalizeSnapshotRecord(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: `snapshot[${index}] must be a JSON object` };
  if (raw.blockingCount === undefined && raw.verdict === undefined) return { ok: false, reason: `snapshot[${index}] missing verdict and blockingCount` };
  const blockingCount = toNonNegInt(raw.blockingCount, 0); const advisoryCount = toNonNegInt(raw.advisoryCount, 0); const notCheckedCount = toNonNegInt(raw.notCheckedCount, 0);
  const sbomComponentCount = raw.sbomComponentCount === undefined || raw.sbomComponentCount === null ? null : toNonNegInt(raw.sbomComponentCount, null);
  if ([blockingCount, advisoryCount, notCheckedCount, sbomComponentCount].some(Number.isNaN)) return { ok: false, reason: `snapshot[${index}] has invalid counts` };
  return {
    ok: true,
    snapshot: {
      label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : `snapshot-${index + 1}`,
      timestampIso: typeof raw.timestampIso === 'string' && raw.timestampIso.trim() ? raw.timestampIso.trim() : null,
      verdict: normalizeVerdict(raw.verdict, blockingCount > 0 ? 'BLOCKED' : (advisoryCount > 0 ? 'ADVISORY' : 'PASSED')),
      blockingCount, advisoryCount, notCheckedCount, ruleCounts: normalizeRuleCounts(raw.ruleCounts),
      sbomComponentCount, signatureVerified: typeof raw.signatureVerified === 'boolean' ? raw.signatureVerified : null,
    },
  };
}

function diffRuleMaps(prevMap, currMap) {
  if (!prevMap && !currMap) return { newlyIntroducedRules: [], resolvedRules: [] };
  const a = prevMap || {}; const b = currMap || {};
  const newlyIntroducedRules = []; const resolvedRules = [];
  for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    if ((a[k] || 0) === 0 && (b[k] || 0) > 0) newlyIntroducedRules.push(k);
    else if ((a[k] || 0) > 0 && (b[k] || 0) === 0) resolvedRules.push(k);
  }
  return { newlyIntroducedRules, resolvedRules };
}

const computeTrendDigest = (p) => sha256(canonicalJson({
  schemaVersion: 1, verdict: p.verdict, direction: p.direction,
  snapshots: p.snapshots, deltas: p.deltas, periods: p.periods, notChecked: p.notChecked,
}));

function signTrendStatement(statement, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] };
}

function formatMarkdownReport(r) {
  const fmt = (n) => (n > 0 ? `+${n}` : String(n));
  const lines = [
    '# GateTest Continuous-Monitoring Compliance Trend Report', '',
    `- **Verdict:** ${r.verdict}`, `- **Direction:** ${r.direction}`,
    `- **Snapshots Compared:** ${r.snapshotCount}`, `- **Trend Digest (SHA-256):** \`${r.trendDigestSha256}\``,
  ];
  if (r.deltas) {
    const d = r.deltas;
    lines.push(`- **Blocking Delta:** ${fmt(d.blockingDelta)}`, `- **Advisory Delta:** ${fmt(d.advisoryDelta)}`, `- **Not-Checked Delta:** ${fmt(d.notCheckedDelta)}`, `- **Signature Regression:** ${d.signatureRegressions ? 'YES (BLOCKED)' : 'None'}`);
    if (d.newlyIntroducedRules.length) lines.push(`- **Newly Introduced Rules:** ${d.newlyIntroducedRules.join(', ')}`);
    if (d.resolvedRules.length) lines.push(`- **Resolved Rules:** ${d.resolvedRules.join(', ')}`);
  }
  lines.push('', '## Snapshot Timeline', '', '| # | Label | Timestamp | Verdict | Blocking | Advisory | Not Checked | Signature |', '|---|---|---|---|---|---|---|---|');
  if (!r.snapshots.length) lines.push('| - | none | - | NOT CHECKED | 0 | 0 | 0 | n/a |');
  else r.snapshots.forEach((s, i) => lines.push(`| ${i + 1} | ${s.label} | ${s.timestampIso || 'n/a'} | ${s.verdict} | ${s.blockingCount} | ${s.advisoryCount} | ${s.notCheckedCount} | ${s.signatureVerified === true ? 'VERIFIED' : (s.signatureVerified === false ? 'UNVERIFIED' : 'n/a')} |`));
  if (r.notChecked.length) lines.push('', '## Not Checked / Refused Inputs', '', ...r.notChecked.map((x) => `- \`${x.path || x.label || 'input'}\`: ${x.reason}`));
  lines.push('', `**Continuous-Monitoring Summary:** ${r.reason}`, '');
  return lines.join('\n');
}

function compareComplianceSnapshots(snapshots, opts = {}) {
  const generatedAt = typeof opts.generatedAt === 'string' && opts.generatedAt.trim() ? opts.generatedAt.trim() : new Date().toISOString();
  const notChecked = Array.isArray(opts.notChecked) ? [...opts.notChecked] : [];
  const valid = [];
  if (!Array.isArray(snapshots)) notChecked.push({ label: 'snapshots', reason: 'snapshots input must be an array of at least 2 records' });
  else snapshots.forEach((item, idx) => { const r = normalizeSnapshotRecord(item, idx); if (r.ok) valid.push(r.snapshot); else notChecked.push({ label: `snapshot-${idx + 1}`, reason: r.reason }); });
  if (valid.length < 2 || notChecked.length > 0) {
    const reason = notChecked.length > 0 ? `Continuous-monitoring comparison incomplete (${notChecked.length} refused/invalid input(s))` : `At least 2 valid compliance snapshots are required (received ${valid.length})`;
    const base = { schemaVersion: 1, ok: false, verdict: 'NOT CHECKED', exitCode: 2, direction: 'NOT_CHECKED', reason, generatedAt, snapshotCount: valid.length, blockingDelta: null, advisoryDelta: null, notCheckedDelta: null, newlyIntroducedRules: [], resolvedRules: [], signatureRegressions: false, deltas: null, baseline: valid[0] || null, latest: valid[valid.length - 1] || null, snapshots: valid, periods: [], notChecked };
    const report = { ...base, trendDigestSha256: computeTrendDigest(base), dsse: null };
    report.markdownReport = formatMarkdownReport(report);
    return report;
  }
  const baseline = valid[0];
  const latest = valid[valid.length - 1];
  const blockingDelta = latest.blockingCount - baseline.blockingCount;
  const advisoryDelta = latest.advisoryCount - baseline.advisoryCount;
  const notCheckedDelta = latest.notCheckedCount - baseline.notCheckedCount;
  const sbomComponentDelta = baseline.sbomComponentCount !== null && latest.sbomComponentCount !== null ? latest.sbomComponentCount - baseline.sbomComponentCount : null;
  const { newlyIntroducedRules, resolvedRules } = diffRuleMaps(baseline.ruleCounts, latest.ruleCounts);
  const signatureRegressions = baseline.signatureVerified === true && latest.signatureVerified === false;
  const periods = valid.slice(1).map((curr, idx) => {
    const prev = valid[idx];
    const rd = diffRuleMaps(prev.ruleCounts, curr.ruleCounts);
    return { from: prev.label, to: curr.label, fromTimestamp: prev.timestampIso, toTimestamp: curr.timestampIso, blockingDelta: curr.blockingCount - prev.blockingCount, advisoryDelta: curr.advisoryCount - prev.advisoryCount, notCheckedDelta: curr.notCheckedCount - prev.notCheckedCount, newlyIntroducedRules: rd.newlyIntroducedRules, resolvedRules: rd.resolvedRules, signatureRegression: prev.signatureVerified === true && curr.signatureVerified === false };
  });
  let direction = 'STABLE';
  if (blockingDelta > 0 || signatureRegressions || notCheckedDelta > 0 || (baseline.verdict !== 'BLOCKED' && latest.verdict === 'BLOCKED')) direction = 'REGRESSING';
  else if (blockingDelta < 0 || notCheckedDelta < 0 || advisoryDelta < 0 || (baseline.verdict === 'BLOCKED' && latest.verdict !== 'BLOCKED') || resolvedRules.length > newlyIntroducedRules.length) direction = 'IMPROVING';
  let verdict = 'PASSED';
  let exitCode = 0;
  let reason = `Compliance posture ${direction.toLowerCase()} across ${valid.length} snapshots (blockingDelta=${blockingDelta}, notCheckedDelta=${notCheckedDelta})`;
  if (blockingDelta > 0 || latest.verdict === 'BLOCKED' || signatureRegressions) {
    verdict = 'BLOCKED'; exitCode = 1;
    const causes = [blockingDelta > 0 ? `blockingDelta=+${blockingDelta}` : null, latest.verdict === 'BLOCKED' ? 'latest verdict is BLOCKED' : null, signatureRegressions ? 'signature verification regressed' : null].filter(Boolean);
    reason = `Compliance trend BLOCKED: ${causes.join('; ')}`;
  } else if (notCheckedDelta > 0 || latest.verdict === 'ADVISORY') {
    verdict = 'ADVISORY';
    reason = notCheckedDelta > 0 ? `Compliance coverage dropped (notCheckedDelta=+${notCheckedDelta}); review required` : 'Latest compliance snapshot is ADVISORY';
  } else if (latest.verdict === 'NOT CHECKED') {
    verdict = 'NOT CHECKED'; exitCode = 2; reason = 'Latest compliance snapshot is NOT CHECKED; cannot attest PASSED';
  }
  const deltas = { blockingDelta, advisoryDelta, notCheckedDelta, sbomComponentDelta, newlyIntroducedRules, resolvedRules, signatureRegressions };
  const base = { schemaVersion: 1, ok: verdict !== 'NOT CHECKED', verdict, exitCode, direction, reason, generatedAt, snapshotCount: valid.length, blockingDelta, advisoryDelta, notCheckedDelta, newlyIntroducedRules, resolvedRules, signatureRegressions, deltas, baseline, latest, snapshots: valid, periods, notChecked };
  const trendDigestSha256 = computeTrendDigest(base);
  const dsse = opts.privateKeyPem ? signTrendStatement({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: opts.subjectName || 'compliance-trend-diff', digest: { sha256: trendDigestSha256 } }], predicateType: TREND_PREDICATE_TYPE, predicate: { generatedAt, verdict, direction, snapshotCount: valid.length, deltas, periods, snapshots: valid, notChecked, trendDigestSha256 } }, opts.privateKeyPem) : null;
  const report = { ...base, trendDigestSha256, dsse };
  report.markdownReport = formatMarkdownReport(report);
  return report;
}

function readRegularFileNoFollow(filePath, maxBytes = MAX_SNAPSHOT_BYTES) {
  const resolved = path.resolve(String(filePath));
  let fd;
  try { fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    const isSym = err && (err.code === 'ELOOP' || err.code === 'EMLINK');
    return { ok: false, code: err.code || 'EIO', reason: isSym ? 'symlink refused by O_NOFOLLOW' : `open failed: ${err.code || err.message}` };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, code: 'EINVAL', reason: 'path is not a regular file' };
    if (stat.size > maxBytes) return { ok: false, code: 'EFBIG', reason: `file exceeds size ceiling (${stat.size} > ${maxBytes} bytes)` };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } finally { fs.closeSync(fd); }
}

function writeFileAtomicNoFollow(destPath, content) {
  const resolved = path.resolve(String(destPath));
  const checkNoSym = () => {
    try { if (fs.lstatSync(resolved).isSymbolicLink()) { const e = new Error(`Symlink destination refused by O_NOFOLLOW: ${resolved}`); e.code = 'ELOOP'; throw e; } } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  };
  checkNoSym();
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o755 });
  const tmpPath = path.join(fs.realpathSync(path.dirname(resolved)), `.gt-trend-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
  try { fs.writeFileSync(fd, Buffer.from(content, 'utf8')); fs.fsyncSync(fd); } catch (err) {
    fs.closeSync(fd);
    try { fs.unlinkSync(tmpPath); } catch (uErr) { throw new Error(`Write failed (${err.message}); cleanup failed (${uErr.message})`); }
    throw err;
  }
  fs.closeSync(fd);
  try { checkNoSym(); fs.renameSync(tmpPath, resolved); } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (uErr) { throw new Error(`Finalize failed (${err.message}); cleanup failed (${uErr.message})`); }
    throw err;
  }
  return resolved;
}

function extractSnapshotFromDocument(doc, fallbackLabel) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  if (typeof doc.blockingCount === 'number') return { ...doc, label: doc.label || fallbackLabel, timestampIso: doc.timestampIso || doc.timestamp || null };
  if (Array.isArray(doc.repos) && doc.summary && typeof doc.summary.totalRepos === 'number') {
    const s = doc.summary;
    return {
      label: doc.label || doc.title || fallbackLabel, timestampIso: doc.generatedAt || null, verdict: normalizeVerdict(doc.verdict, 'NOT CHECKED'),
      blockingCount: Number(s.blocked || 0), advisoryCount: Number(s.advisory || 0),
      notCheckedCount: Number(s.notChecked || 0) + Number(s.skippedEntries || (Array.isArray(doc.notChecked) ? doc.notChecked.length : 0)),
      ruleCounts: null, sbomComponentCount: doc.repos.reduce((acc, r) => acc + (Number(r && r.sbomCount) || 0), 0),
      signatureVerified: s.totalRepos > 0 ? Number(s.verifiedSignatures || 0) === s.totalRepos : null,
    };
  }
  const ruleCounts = {};
  let blockingCount = 0; let advisoryCount = 0; let hasFindings = false;
  const tally = (sev, rule) => { const s = String(sev || 'warning').toLowerCase(); if (s === 'error' || s === 'critical') blockingCount += 1; else advisoryCount += 1; ruleCounts[rule] = (ruleCounts[rule] || 0) + 1; };
  if (Array.isArray(doc.findings)) { hasFindings = true; for (const f of doc.findings) if (f && typeof f === 'object' && !f.suppressed) tally(f.severity, String(f.rule || f.ruleId || f.name || f.id || 'unnamed-rule')); }
  else if (Array.isArray(doc.results)) { hasFindings = true; for (const m of doc.results) for (const c of (m && m.checks) || []) if (c && !c.passed && !c.suppressed) tally(c.severity, `${m.module || 'scan'}:${c.name || 'check'}`); }
  else if (doc.summary && typeof doc.summary === 'object') { blockingCount = Number(doc.summary.blockingFailures ?? doc.summary.blocking ?? 0) || 0; advisoryCount = Number(doc.summary.warnings ?? doc.summary.advisory ?? 0) || 0; }
  const notCheckedCount = Array.isArray(doc.notChecked) ? doc.notChecked.length : (doc.provenance && Array.isArray(doc.provenance.notChecked) ? doc.provenance.notChecked.length : Number((doc.summary && doc.summary.notCheckedCount) || 0));
  const rawVerdict = doc.verdict || (doc.gatetest && doc.gatetest.gateStatus) || doc.gateStatus || (doc.summary && doc.summary.gateStatus);
  return {
    label: doc.label || fallbackLabel, timestampIso: doc.timestampIso || doc.timestamp || (doc.gatetest && doc.gatetest.timestamp) || (doc.provenance && doc.provenance.timestamp) || null,
    verdict: doc.summary && doc.summary.nothingChecked === true ? 'NOT CHECKED' : normalizeVerdict(rawVerdict, blockingCount > 0 ? 'BLOCKED' : (advisoryCount > 0 ? 'ADVISORY' : 'PASSED')),
    blockingCount, advisoryCount, notCheckedCount, ruleCounts: hasFindings ? ruleCounts : null,
    sbomComponentCount: doc.sbom && Array.isArray(doc.sbom.components) ? doc.sbom.components.length : (doc.sbom && typeof doc.sbom.componentCount === 'number' ? doc.sbom.componentCount : null),
    signatureVerified: typeof doc.signatureVerified === 'boolean' ? doc.signatureVerified : (doc.attestation && typeof doc.attestation.verified === 'boolean' ? doc.attestation.verified : null),
  };
}

function compareSnapshotFiles(filePaths, opts = {}) {
  const notChecked = []; const snapshots = [];
  if (!Array.isArray(filePaths) || !filePaths.length) return compareComplianceSnapshots([], { ...opts, notChecked: [{ path: '.', reason: 'no snapshot file paths provided' }] });
  for (const fp of filePaths) {
    const readRes = readRegularFileNoFollow(fp, MAX_SNAPSHOT_BYTES);
    if (!readRes.ok) { notChecked.push({ path: String(fp), reason: readRes.reason }); continue; }
    let parsed;
    try { parsed = JSON.parse(readRes.content); } catch (err) { notChecked.push({ path: String(fp), reason: `invalid JSON: ${err.message}` }); continue; }
    const extracted = extractSnapshotFromDocument(parsed, path.basename(String(fp), path.extname(String(fp))));
    if (!extracted) { notChecked.push({ path: String(fp), reason: 'snapshot file must contain a JSON object' }); continue; }
    snapshots.push(extracted);
  }
  return compareComplianceSnapshots(snapshots, { ...opts, notChecked });
}

function verifyComplianceTrendDsse(dsseEnvelope, publicKeyPem) {
  const fail = (reason, status = 'invalid') => ({ ok: false, verified: false, status, reason });
  if (!dsseEnvelope || typeof dsseEnvelope !== 'object' || Array.isArray(dsseEnvelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Ed25519 public key PEM is required', 'not-checked');
  if (dsseEnvelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${dsseEnvelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(dsseEnvelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or invalid canonical base64');
  if (!Array.isArray(dsseEnvelope.signatures) || !dsseEnvelope.signatures.length) return fail('DSSE envelope missing signatures');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const matching = dsseEnvelope.signatures.filter((s) => s && typeof s === 'object' && safeHexEqual(s.keyid, expectedKeyId));
  if (!matching.length) return fail(`No signature matches trusted public key "${expectedKeyId}"`);
  const pae = dssePae(dsseEnvelope.payloadType, payloadBuf);
  let sigOk = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pubKey, sigBuf)) { sigOk = true; break; } } catch (err) { return fail(`Ed25519 verification error: ${err.message}`); }
  }
  if (!sigOk) return fail('Ed25519 cryptographic signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Decoded DSSE payload is not valid JSON: ${err.message}`); }
  if (!statement || typeof statement !== 'object' || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== TREND_PREDICATE_TYPE) return fail('Invalid in-toto statement type or predicateType');
  const pred = statement.predicate;
  if (!pred || typeof pred !== 'object' || !VALID_VERDICTS.has(pred.verdict)) return fail('Invalid or missing compliance trend predicate verdict');
  const expectedDigest = computeTrendDigest({ verdict: pred.verdict, direction: pred.direction, snapshots: pred.snapshots || [], deltas: pred.deltas || null, periods: pred.periods || [], notChecked: pred.notChecked || [] });
  const subjDigest = Array.isArray(statement.subject) && statement.subject[0] && statement.subject[0].digest && statement.subject[0].digest.sha256;
  if (!safeHexEqual(pred.trendDigestSha256, expectedDigest) || !safeHexEqual(subjDigest, expectedDigest)) return fail('Compliance trend digest mismatch inside signed DSSE payload');
  return { ok: true, verified: true, status: 'verified', keyId: expectedKeyId, verdict: pred.verdict, direction: pred.direction, trendDigestSha256: expectedDigest, statement, reason: `Compliance trend DSSE v1 Ed25519 verified (keyId=${expectedKeyId}, verdict=${pred.verdict})` };
}

module.exports = { TREND_PREDICATE_TYPE, MAX_KEY_BYTES, compareComplianceSnapshots, compareSnapshotFiles, verifyComplianceTrendDsse, extractSnapshotFromDocument, readRegularFileNoFollow, writeFileAtomicNoFollow };
