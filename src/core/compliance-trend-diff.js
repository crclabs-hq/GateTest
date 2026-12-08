'use strict';

/**
 * Continuous-Monitoring Compliance Trend & Drift Comparator (SOC2 Type II / ISO-27001 / EU CRA).
 * Computes deterministic posture deltas across chronological snapshots, enforces four-state
 * honesty, refuses symlinks via O_NOFOLLOW, and optionally signs/verifies Ed25519 DSSE v1.
 */

const path = require('node:path');
const { canonicalJson, sha256Hex, safeHexEqual, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');
const { readRegularFileNoFollow: readFileNoFollowCore } = require('./safe-fs');
const { writeFileAtomic } = require('./atomic-write');

const TREND_PREDICATE_TYPE = 'https://gatetest.io/attestations/compliance-trend-report/v1';
const VALID_VERDICTS = Object.freeze(new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']));
const MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const toNonNegInt = (v, fb = null) => (v === undefined || v === null || v === '' ? fb : (!Number.isFinite(Number(v)) || Number(v) < 0 ? Number.NaN : Math.trunc(Number(v))));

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

const computeTrendDigest = (p) => sha256Hex(canonicalJson({
  schemaVersion: 1, verdict: p.verdict, direction: p.direction,
  snapshots: p.snapshots, deltas: p.deltas, periods: p.periods, notChecked: p.notChecked,
}));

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
  const predicate = { generatedAt, verdict, direction, snapshotCount: valid.length, deltas, periods, snapshots: valid, notChecked, trendDigestSha256 };
  const dsse = opts.privateKeyPem ? signDsseStatement(predicate, opts.privateKeyPem, {
    predicateType: TREND_PREDICATE_TYPE,
    keyId: opts.keyId,
    buildSubjects: () => [{ name: opts.subjectName || 'compliance-trend-diff', digest: { sha256: trendDigestSha256 } }],
  }) : null;
  const report = { ...base, trendDigestSha256, dsse };
  report.markdownReport = formatMarkdownReport(report);
  return report;
}

const readRegularFileNoFollow = (filePath, maxBytes = MAX_SNAPSHOT_BYTES, rootPrefix = null) => {
  const r = readFileNoFollowCore(filePath, maxBytes, rootPrefix);
  if (r.ok) return { ok: true, content: r.content };
  const reason = r.reason === 'symlink-refused' ? 'symlink refused by O_NOFOLLOW' : (r.reason === 'file-too-large' ? `file exceeds size ceiling (${r.size} > ${maxBytes} bytes)` : (r.reason === 'not-regular-file' ? 'path is not a regular file' : r.reason));
  return { ok: false, code: r.code, reason };
};

const writeFileAtomicNoFollow = (destPath, content) => writeFileAtomic(destPath, content, { mode: 0o644, ensureDir: true, dirMode: 0o755, label: 'O_NOFOLLOW output' });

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
  const res = verifyDsseStatement(dsseEnvelope, publicKeyPem, { predicateType: TREND_PREDICATE_TYPE });
  if (!res.ok) return fail(res.reason, res.status === 'not-checked' ? 'not-checked' : 'invalid');
  const pred = res.predicate;
  if (!VALID_VERDICTS.has(pred.verdict)) return fail('Invalid or missing compliance trend predicate verdict');
  const expectedDigest = computeTrendDigest({ verdict: pred.verdict, direction: pred.direction, snapshots: pred.snapshots || [], deltas: pred.deltas || null, periods: pred.periods || [], notChecked: pred.notChecked || [] });
  const subjDigest = res.statement.subject[0] && res.statement.subject[0].digest && res.statement.subject[0].digest.sha256;
  if (!safeHexEqual(pred.trendDigestSha256, expectedDigest) || !safeHexEqual(subjDigest, expectedDigest)) return fail('Compliance trend digest mismatch inside signed DSSE payload');
  return { ok: true, verified: true, status: 'verified', keyId: res.keyId, verdict: pred.verdict, direction: pred.direction, trendDigestSha256: expectedDigest, statement: res.statement, reason: `Compliance trend DSSE v1 Ed25519 verified (keyId=${res.keyId}, verdict=${pred.verdict})` };
}

module.exports = { TREND_PREDICATE_TYPE, MAX_KEY_BYTES, compareComplianceSnapshots, compareSnapshotFiles, verifyComplianceTrendDsse, extractSnapshotFromDocument, readRegularFileNoFollow, writeFileAtomicNoFollow };
