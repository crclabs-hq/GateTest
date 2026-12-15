'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DEFAULT_MAX_FINDING_IDS = 25;
const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const BLOCKING_LEVELS = new Set(['blocking', 'block', 'error', 'critical', 'high']);
const WARNING_LEVELS = new Set(['warning', 'warn', 'advisory', 'medium', 'low']);
const NOT_CHECKED_STATUSES = new Set(['not_checked', 'not checked', 'skipped', 'error', 'crashed', 'timeout']);
let tmpSeq = 0;

const toFiniteNumber = (v, fallback = null) => (v !== null && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)) ? Number(v) : fallback);
const toNonNegNumber = (v) => (typeof v !== 'boolean' && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

function parseResultObject(resultJson) {
  let obj = resultJson;
  if (typeof resultJson === 'string') {
    try { obj = JSON.parse(resultJson); } catch (err) { return err ? null : null; }
  }
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
}

function computeModuleCounts(obj) {
  if (obj.moduleCounts && typeof obj.moduleCounts === 'object') {
    const mc = obj.moduleCounts;
    return { total: toNonNegNumber(mc.total), passed: toNonNegNumber(mc.passed), blocked: toNonNegNumber(mc.blocked), notChecked: toNonNegNumber(mc.notChecked) };
  }
  const modules = Array.isArray(obj.modules) ? obj.modules : [];
  const counts = { total: modules.length, passed: 0, blocked: 0, notChecked: 0 };
  for (const mod of modules) {
    const st = String((mod && (mod.status || mod.verdict || mod.outcome)) || '').toLowerCase();
    if (NOT_CHECKED_STATUSES.has(st)) counts.notChecked += 1;
    else if (st === 'blocked' || st === 'fail' || st === 'failed') counts.blocked += 1;
    else counts.passed += 1;
  }
  return counts;
}

function extractFindingStats(obj, maxIds) {
  const findings = Array.isArray(obj.findings) ? obj.findings : [];
  let blocking = 0;
  let warning = 0;
  const primary = [];
  const secondary = [];
  const seen = new Set();
  for (const f of findings) {
    if (!f || typeof f !== 'object') continue;
    const lvl = String(f.band || f.severity || f.level || '').toLowerCase();
    const isBlock = Boolean(f.blocking) || BLOCKING_LEVELS.has(lvl);
    if (isBlock) blocking += 1;
    else if (WARNING_LEVELS.has(lvl)) warning += 1;
    const id = f.ruleId || f.rule_id || f.id || f.code || f.rule;
    if (typeof id === 'string' && id && !seen.has(id)) {
      seen.add(id);
      (isBlock ? primary : secondary).push(id);
    }
  }
  const explicit = Array.isArray(obj.topFindingIds) ? obj.topFindingIds.filter((x) => typeof x === 'string' && x) : null;
  return { blocking, warning, topFindingIds: (explicit || [...primary, ...secondary]).slice(0, maxIds) };
}

function compressScanResultSummary(resultJson, opts = {}) {
  let obj = parseResultObject(resultJson);
  if (!obj) return { status: 'not_checked', reason: 'invalid_result_json' };
  if (obj.slimVersion === 1 && obj.encoding === 'gzip+base64') {
    const unpacked = decompressScanResultSummary(obj);
    if (unpacked.status === 'not_checked') return unpacked;
    obj = unpacked;
  }
  const nested = obj.summary && typeof obj.summary === 'object' ? obj.summary : {};
  const maxIds = Number.isInteger(opts.maxFindingIds) && opts.maxFindingIds > 0 ? opts.maxFindingIds : DEFAULT_MAX_FINDING_IDS;
  const moduleCounts = computeModuleCounts(obj);
  const stats = extractFindingStats(obj, maxIds);
  const summary = {
    slimVersion: 1,
    verdict: obj.verdict || obj.gateStatus || obj.gate_status || nested.verdict || 'NOT CHECKED',
    grade: obj.grade ?? nested.grade ?? null,
    score: toFiniteNumber(obj.score ?? nested.score, null),
    blockingCount: toFiniteNumber(obj.blockingCount ?? obj.blocking_count ?? nested.blockingCount, stats.blocking),
    warningCount: toFiniteNumber(obj.warningCount ?? obj.warning_count ?? nested.warningCount, stats.warning),
    notCheckedCount: toFiniteNumber(obj.notCheckedCount ?? obj.not_checked_count ?? nested.notCheckedCount, moduleCounts.notChecked),
    moduleCounts,
    commitSha: obj.commitSha || obj.commit_sha || obj.sha || nested.commitSha || null,
    topFindingIds: stats.topFindingIds,
  };
  if (opts.gzip === true) {
    const payload = zlib.gzipSync(Buffer.from(JSON.stringify(summary), 'utf8')).toString('base64');
    return { slimVersion: 1, encoding: 'gzip+base64', verdict: summary.verdict, commitSha: summary.commitSha, payload };
  }
  return summary;
}

function decompressScanResultSummary(slim) {
  if (!slim || typeof slim !== 'object') return { status: 'not_checked', reason: 'invalid_compressed_summary' };
  if (slim.encoding === 'gzip+base64' && typeof slim.payload === 'string') {
    try {
      const parsed = JSON.parse(zlib.gunzipSync(Buffer.from(slim.payload, 'base64')).toString('utf8'));
      return parsed && typeof parsed === 'object' ? parsed : { status: 'not_checked', reason: 'invalid_compressed_summary' };
    } catch (err) {
      return { status: 'not_checked', reason: err && err.code ? err.code : 'corrupt_gzip_summary' };
    }
  }
  return slim.slimVersion === 1 ? slim : { status: 'not_checked', reason: 'invalid_compressed_summary' };
}

function measurePer1000ScansGrowth(sampleResults, opts = {}) {
  const empty = (reason, skippedCount = 0) => ({ status: 'not_checked', reason, sampleCount: 0, skippedCount, rawBytesPer1000: 0, slimBytesPer1000: 0, savedBytesPer1000: 0, reductionPct: 0 });
  if (!Array.isArray(sampleResults) || sampleResults.length === 0) return empty('empty_sample_results');
  let totalRaw = 0;
  let totalSlim = 0;
  let validCount = 0;
  let skippedCount = 0;
  for (const sample of sampleResults) {
    const slim = compressScanResultSummary(sample, opts);
    if (slim.status === 'not_checked') { skippedCount += 1; continue; }
    totalRaw += Buffer.byteLength(typeof sample === 'string' ? sample : JSON.stringify(sample), 'utf8');
    totalSlim += Buffer.byteLength(JSON.stringify(slim), 'utf8');
    validCount += 1;
  }
  if (validCount === 0) return empty('no_valid_samples', skippedCount);
  const scale = 1000 / validCount;
  const rawBytesPer1000 = Math.round(totalRaw * scale);
  const slimBytesPer1000 = Math.round(totalSlim * scale);
  const savedBytesPer1000 = rawBytesPer1000 - slimBytesPer1000;
  const reductionPct = rawBytesPer1000 > 0 ? Number(((savedBytesPer1000 / rawBytesPer1000) * 100).toFixed(2)) : 0;
  return { status: 'ok', sampleCount: validCount, skippedCount, rawBytesPer1000, slimBytesPer1000, savedBytesPer1000, reductionPct };
}

function toUtcDay(row) {
  const preDay = row.utc_day ?? row.utcDay;
  if (typeof preDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(preDay)) {
    const dt = new Date(`${preDay}T00:00:00.000Z`);
    return Number.isFinite(dt.getTime()) && dt.toISOString().slice(0, 10) === preDay ? preDay : null;
  }
  const raw = row.occurred_at ?? row.occurredAt ?? row.created_at ?? row.createdAt ?? row.timestamp ?? row.ts;
  if (raw === undefined || raw === null || raw === '') return null;
  const dt = raw instanceof Date ? raw : new Date(raw);
  return Number.isFinite(dt.getTime()) ? dt.toISOString().slice(0, 10) : null;
}

function compareBuckets(a, b) {
  if (a.utcDay !== b.utcDay) return a.utcDay < b.utcDay ? -1 : 1;
  if (a.surface !== b.surface) return a.surface < b.surface ? -1 : 1;
  return a.tier === b.tier ? 0 : (a.tier < b.tier ? -1 : 1);
}

function rollupDailyUsageRows(rows) {
  if (!Array.isArray(rows)) return { status: 'not_checked', reason: 'invalid_rows', buckets: [], skippedRows: 0 };
  const map = new Map();
  let skippedRows = 0;
  for (const row of rows) {
    const utcDay = row && typeof row === 'object' ? toUtcDay(row) : null;
    if (!utcDay) { skippedRows += 1; continue; }
    const surface = typeof row.surface === 'string' && row.surface.trim() ? row.surface.trim() : 'api';
    const rawTier = (typeof row.tier === 'string' && row.tier.trim()) ? row.tier : (row.model_tier ?? row.modelTier);
    const tier = typeof rawTier === 'string' && rawTier.trim() ? rawTier.trim() : 'unknown';
    const hasCount = row.event_count !== undefined || row.eventCount !== undefined;
    const countInc = hasCount ? toNonNegNumber(row.event_count ?? row.eventCount) : 1;
    if (hasCount && countInc === 0) { skippedRows += 1; continue; }
    const key = `${utcDay}\0${surface}\0${tier}`;
    let b = map.get(key);
    if (!b) { b = { utcDay, surface, tier, eventCount: 0, totalTokens: 0, totalCostUsd: 0, totalWallMs: 0, totalBytesRead: 0 }; map.set(key, b); }
    const splitTok = toNonNegNumber(row.tokens_in) + toNonNegNumber(row.tokens_out);
    b.eventCount += countInc;
    b.totalTokens += splitTok > 0 ? splitTok : toNonNegNumber(row.tokens ?? row.totalTokens ?? row.total_tokens);
    b.totalCostUsd += toNonNegNumber(row.usd_estimated ?? row.costUsd ?? row.cost_usd ?? row.totalCostUsd ?? row.total_cost_usd);
    b.totalWallMs += toNonNegNumber(row.duration_ms ?? row.wallMs ?? row.wall_ms ?? row.totalWallMs ?? row.total_wall_ms);
    b.totalBytesRead += toNonNegNumber(row.bytes_read ?? row.bytesRead ?? row.totalBytesRead ?? row.total_bytes_read);
  }
  const buckets = [...map.values()].map((b) => ({ ...b, totalCostUsd: Number(b.totalCostUsd.toFixed(6)) })).sort(compareBuckets);
  return { status: 'ok', buckets, skippedRows };
}

function computeEntryBytes(entryPath) {
  let st;
  try { st = fs.lstatSync(entryPath); } catch (err) { if (err && err.code === 'ENOENT') return 0; throw err; }
  if (st.isSymbolicLink() || !st.isDirectory()) return st.size;
  let total = st.size;
  let children;
  try { children = fs.readdirSync(entryPath, { withFileTypes: true }); } catch (err) { if (err && err.code === 'ENOENT') return total; throw err; }
  for (const child of children) total += computeEntryBytes(path.join(entryPath, child.name));
  return total;
}

function sweepExpiredTempEntries({ tmpDir, prefixes = ['gt-'], maxAgeMs = DEFAULT_MAX_AGE_MS, now = Date.now(), dryRun = false } = {}) {
  const fail = (reason) => ({ status: 'not_checked', reason, removed: [], kept: [], bytesFreed: 0, skippedForeign: 0 });
  if (typeof tmpDir !== 'string' || !tmpDir.trim()) return fail('invalid_tmp_dir');
  if (!Array.isArray(prefixes) || !prefixes.length || prefixes.some((p) => typeof p !== 'string' || !p || p.includes('/') || p.includes('\\') || p.includes('..'))) return fail('invalid_prefixes');
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0 || !Number.isFinite(now)) return fail('invalid_age_bounds');
  let rootReal;
  let entries;
  try {
    rootReal = fs.realpathSync(tmpDir);
    if (!fs.statSync(rootReal).isDirectory()) return fail('tmp_dir_not_directory');
    entries = fs.readdirSync(rootReal, { withFileTypes: true });
  } catch (err) { return fail(err && err.code ? err.code : 'tmp_dir_unreadable'); }
  const rootPrefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  const removed = [];
  const kept = [];
  let bytesFreed = 0;
  let skippedForeign = 0;
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  for (const entry of entries) {
    if (!prefixes.some((p) => entry.name.startsWith(p))) { skippedForeign += 1; continue; }
    if (entry.isSymbolicLink()) { skippedForeign += 1; continue; }
    const entryPath = path.join(rootReal, entry.name);
    if (!entryPath.startsWith(rootPrefix)) { skippedForeign += 1; continue; }
    let mtimeMs;
    try {
      const fd = fs.openSync(entryPath, fs.constants.O_RDONLY | noFollow);
      try { mtimeMs = fs.fstatSync(fd).mtimeMs; } finally { fs.closeSync(fd); }
    } catch (err) { skippedForeign += err ? 1 : 1; continue; }
    if (now - mtimeMs <= maxAgeMs) { kept.push(entry.name); continue; }
    bytesFreed += computeEntryBytes(entryPath);
    if (!dryRun) {
      try { fs.rmSync(entryPath, { recursive: true, force: false }); } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
    }
    removed.push(entry.name);
  }
  return { status: 'ok', removed: removed.sort(), kept: kept.sort(), bytesFreed, skippedForeign };
}

function pruneExcessBackups(filePath, maxBackups) {
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.`;
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(prefix) || !name.endsWith('.gz')) continue;
    const mid = name.slice(prefix.length, -3);
    if (!/^\d+$/.test(mid)) continue;
    const idx = Number(mid);
    if (idx > maxBackups || idx < 1) fs.unlinkSync(path.join(dir, name));
  }
}

function rotateTelemetryJsonl({ filePath, maxBytes, maxBackups = 5, maxAgeMs, now = Date.now() } = {}) {
  const fail = (reason, originalBytes = 0) => ({ rotated: false, status: 'not_checked', reason, originalBytes, compressedBytes: 0, archivePath: null });
  if (typeof filePath !== 'string' || !filePath.trim() || !Number.isFinite(maxBytes) || maxBytes <= 0 || !Number.isInteger(maxBackups) || maxBackups < 0) return fail('invalid_options');
  if (maxAgeMs !== undefined && (!Number.isFinite(maxAgeMs) || maxAgeMs < 0 || !Number.isFinite(now))) return fail('invalid_options');
  let stat;
  try {
    stat = fs.lstatSync(filePath);
    if (!stat.isFile()) return fail('not_a_regular_file');
    fs.accessSync(filePath, fs.constants.R_OK);
  } catch (err) { return fail(err && err.code ? err.code : 'unreadable'); }
  const ageExceeded = maxAgeMs !== undefined && stat.size > 0 && (now - stat.mtimeMs) > maxAgeMs;
  if (stat.size <= maxBytes && !ageExceeded) return { rotated: false, status: 'ok', originalBytes: stat.size, compressedBytes: 0, archivePath: null };
  tmpSeq += 1;
  const tmpArchive = `${filePath}.tmp-${process.pid}-${Date.now()}-${tmpSeq}.gz`;
  try {
    const raw = fs.readFileSync(filePath);
    let compressedBytes = 0;
    let archivePath = null;
    if (maxBackups > 0) {
      const gz = zlib.gzipSync(raw);
      compressedBytes = gz.length;
      fs.writeFileSync(tmpArchive, gz);
      const oldest = `${filePath}.${maxBackups}.gz`;
      try { fs.unlinkSync(oldest); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
      for (let i = maxBackups - 1; i >= 1; i -= 1) {
        const src = `${filePath}.${i}.gz`;
        try { fs.renameSync(src, `${filePath}.${i + 1}.gz`); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
      }
      archivePath = `${filePath}.1.gz`;
      fs.renameSync(tmpArchive, archivePath);
    }
    fs.truncateSync(filePath, 0);
    pruneExcessBackups(filePath, maxBackups);
    return { rotated: true, status: 'ok', originalBytes: stat.size, compressedBytes, archivePath };
  } catch (err) {
    try { fs.unlinkSync(tmpArchive); } catch (cleanupErr) {
      if (cleanupErr && cleanupErr.code !== 'ENOENT') return fail(cleanupErr.code || 'cleanup_failed', stat.size);
    }
    return fail(err && err.code ? err.code : 'rotation_failed', stat.size);
  }
}

module.exports = {
  compressScanResultSummary,
  decompressScanResultSummary,
  measurePer1000ScansGrowth,
  rollupDailyUsageRows,
  sweepExpiredTempEntries,
  rotateTelemetryJsonl,
};
