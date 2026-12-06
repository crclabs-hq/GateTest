'use strict';
/**
 * Bounded periodic maintenance runner for /api/scan/worker/tick (GT-4.1 + GT-4.2).
 * Self-gates via `maintenance_runs` (24h window, 1h retry, immediate partial continuation)
 * and never crashes the scan tick.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RETENTION_POLICY, SCAN_QUEUE_MIN_DAYS, DEFAULT_MAX_ROWS, planRetentionPurge, executeRetentionPurge } = require('./retention-policy');
const { ensureMaintenanceTable, claimRun, finishRun, DAY_MS, HOUR_MS } = require('./maintenance-runs');
const { purgeExpiredConversations } = require('./support/store');
const { loggedFailure } = require('./api-error');
const { compressScanResultSummary, rollupDailyUsageRows, sweepExpiredTempEntries, rotateTelemetryJsonl } = require('../../../src/core/hot-row-slim');
const { telemetryDir } = require('../../../src/core/telemetry-home');

const MAINTENANCE_JOB = 'retention_and_hot_row_maintenance';
const MERJAX_SUPERSEDE_LOOKBACK_DAYS = 7;
const DEFAULT_SLIM_AGE_DAYS = 30;
const DEFAULT_SLIM_BATCH = 100;
const MAX_SLIM_BATCH = 1_000;
const DEFAULT_TMP_MAX_AGE_MS = DAY_MS;
const DEFAULT_TELEMETRY_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_TELEMETRY_BACKUPS = 5;

const execParamSql = (sql, text, params) => (typeof sql.query === 'function' ? sql.query(text, params) : sql(text, params));
const rowsOf = (res) => (Array.isArray(res) ? res : (res && Array.isArray(res.rows) ? res.rows : null));
const parseDate = (now) => {
  const d = now === undefined ? new Date() : (now instanceof Date ? new Date(now.getTime()) : new Date(now));
  return Number.isFinite(d.getTime()) ? d : null;
};

const defaultTelemetryFiles = (env) => {
  const dir = telemetryDir(env);
  return ['session-fixes.jsonl', path.join('telemetry', 'fix-attempts.jsonl'), 'mcp-telemetry.jsonl'].map((f) => path.join(dir, f));
};

function rotateFiles(files, maxBytes, maxBackups, dryRun) {
  const entries = [];
  let hasError = false;
  for (const filePath of files) {
    if (!fs.existsSync(filePath)) {
      entries.push({ filePath, status: 'ok', rotated: false, reason: 'absent', originalBytes: 0, compressedBytes: 0 });
      continue;
    }
    if (dryRun) {
      try {
        const size = fs.lstatSync(filePath).size;
        entries.push({ filePath, status: 'ok', rotated: false, wouldRotate: size > maxBytes, originalBytes: size, compressedBytes: 0 });
      } catch (err) {
        hasError = true;
        entries.push({ filePath, status: 'not_checked', rotated: false, reason: loggedFailure('maintenance-tick', err, 'telemetry-stat-failed') });
      }
      continue;
    }
    const res = rotateTelemetryJsonl({ filePath, maxBytes, maxBackups });
    if (res.status !== 'ok') hasError = true;
    entries.push({ filePath, ...res });
  }
  return { status: hasError ? 'NOT CHECKED' : 'PASSED', files: entries };
}

/** GT-4.2: slim aged scan_queue.result_json (>30d), roll up daily usage, sweep /tmp, rotate telemetry JSONL. */
async function slimHotRows(opts = {}) {
  const {
    sql, env = process.env, dryRun = false, ageDays = DEFAULT_SLIM_AGE_DAYS, batchSize = DEFAULT_SLIM_BATCH,
    tmpDir = os.tmpdir(), tmpPrefixes = ['gt-'], tmpMaxAgeMs = DEFAULT_TMP_MAX_AGE_MS,
    telemetryFiles, telemetryMaxBytes = DEFAULT_TELEMETRY_MAX_BYTES, telemetryMaxBackups = DEFAULT_TELEMETRY_BACKUPS,
  } = opts || {};
  const nowDate = parseDate(opts && opts.now);
  if (!nowDate) return { status: 'NOT CHECKED', reason: 'invalid-now-timestamp' };
  if (!Number.isInteger(ageDays) || ageDays < 1) return { status: 'NOT CHECKED', reason: 'invalid-age-days' };
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_SLIM_BATCH) return { status: 'NOT CHECKED', reason: 'invalid-batch-size' };
  if (!sql || (typeof sql !== 'function' && typeof sql.query !== 'function')) return { status: 'NOT CHECKED', reason: 'sql-unavailable' };

  let hasError = false;
  const slimCutoffIso = new Date(nowDate.getTime() - ageDays * DAY_MS).toISOString();
  const rollupCutoffIso = new Date(nowDate.getTime() - DAY_MS).toISOString();
  let scanQueue = { status: 'PASSED', checked: 0, slimmed: 0, skipped: 0, rawBytes: 0, slimBytes: 0, savedBytes: 0, cutoffIso: slimCutoffIso };
  try {
    const picked = rowsOf(await execParamSql(
      sql,
      "SELECT id, result_json FROM scan_queue WHERE completed_at IS NOT NULL AND completed_at < $1 AND result_json IS NOT NULL AND (result_json->>'slimVersion') IS NULL ORDER BY completed_at ASC LIMIT $2",
      [slimCutoffIso, batchSize],
    ));
    if (!picked) { hasError = true; scanQueue = { ...scanQueue, status: 'NOT CHECKED', reason: 'unreadable-scan-queue-rows' }; }
    else {
      scanQueue.checked = picked.length;
      for (const row of picked) {
        const slim = compressScanResultSummary(row.result_json);
        if (slim.status === 'not_checked') { scanQueue.skipped += 1; continue; }
        const rawBytes = Buffer.byteLength(typeof row.result_json === 'string' ? row.result_json : JSON.stringify(row.result_json), 'utf8');
        const slimJson = JSON.stringify(slim);
        if (!dryRun) await execParamSql(sql, "UPDATE scan_queue SET result_json = $1::jsonb WHERE id = $2 AND (result_json->>'slimVersion') IS NULL", [slimJson, row.id]);
        scanQueue.slimmed += 1;
        scanQueue.rawBytes += rawBytes;
        scanQueue.slimBytes += Buffer.byteLength(slimJson, 'utf8');
      }
      scanQueue.savedBytes = Math.max(0, scanQueue.rawBytes - scanQueue.slimBytes);
    }
  } catch (err) {
    hasError = true;
    scanQueue = { ...scanQueue, status: 'NOT CHECKED', reason: loggedFailure('maintenance-tick', err, 'scan-queue-slim-failed') };
  }

  let dailyRollup = { status: 'PASSED', bucketCount: 0, skippedRows: 0, buckets: [] };
  try {
    const usageRows = rowsOf(await execParamSql(sql, 'SELECT occurred_at, surface, tier, model_tier, tokens_in, tokens_out, usd_estimated, wall_ms, bytes_read FROM usage_events WHERE occurred_at >= $1 ORDER BY occurred_at ASC LIMIT $2', [rollupCutoffIso, batchSize])) || [];
    const apiRows = rowsOf(await execParamSql(sql, 'SELECT created_at, tier, duration_ms FROM api_calls WHERE created_at >= $1 ORDER BY created_at ASC LIMIT $2', [rollupCutoffIso, batchSize])) || [];
    const rolled = rollupDailyUsageRows([...usageRows, ...apiRows]);
    if (rolled.status !== 'ok') { hasError = true; dailyRollup = { status: 'NOT CHECKED', bucketCount: 0, skippedRows: 0, buckets: [] }; }
    else dailyRollup = { status: 'PASSED', bucketCount: rolled.buckets.length, skippedRows: rolled.skippedRows, buckets: rolled.buckets };
  } catch (err) {
    hasError = true;
    dailyRollup = { status: 'NOT CHECKED', bucketCount: 0, skippedRows: 0, buckets: [], reason: loggedFailure('maintenance-tick', err, 'daily-rollup-failed') };
  }

  const tmpSweep = sweepExpiredTempEntries({ tmpDir, prefixes: tmpPrefixes, maxAgeMs: tmpMaxAgeMs, now: nowDate.getTime(), dryRun });
  if (tmpSweep.status !== 'ok') hasError = true;
  const telemetry = rotateFiles(Array.isArray(telemetryFiles) ? telemetryFiles : defaultTelemetryFiles(env), telemetryMaxBytes, telemetryMaxBackups, dryRun);
  if (telemetry.status !== 'PASSED') hasError = true;
  return { status: hasError ? 'NOT CHECKED' : 'PASSED', dryRun, scanQueue, dailyRollup, tmpSweep, telemetry };
}

const summarizeRetention = (r) => ({
  status: r.status, dryRun: r.dryRun, totalDeleted: r.totalDeleted, totalWouldDelete: r.totalWouldDelete,
  ...(r.reason ? { reason: r.reason } : {}),
  tables: (r.results || []).map((t) => ({ dataClass: t.dataClass, table: t.table, status: t.status, deletedRows: t.deletedRows, wouldDeleteRows: t.wouldDeleteRows })),
});

/** Throttled worker-tick maintenance hook (GT-4.1 retention purge + support purge + GT-4.2 hot-row slim). Never throws. */
async function runMaintenanceTick(opts = {}) {
  try {
    const { sql, env = process.env, dryRun = false, minIntervalMs = DAY_MS, retryAfterMs = HOUR_MS, maxRowsPerTable = DEFAULT_MAX_ROWS, slimOpts = {} } = opts || {};
    if (!sql || typeof sql !== 'function') return { ran: false, status: 'NOT CHECKED', reason: 'no-database' };
    const nowDate = parseDate(opts && opts.now);
    if (!nowDate) return { ran: false, status: 'NOT CHECKED', reason: 'invalid-now-timestamp' };

    await ensureMaintenanceTable(sql);
    if (!(await claimRun(sql, MAINTENANCE_JOB, { now: nowDate, minIntervalMs, retryAfterMs }))) return { ran: false, status: 'SKIPPED', reason: 'not-due' };
    const plan = planRetentionPurge({ now: nowDate, maxRowsPerTable });
    const retentionRaw = await executeRetentionPurge({ sql, plan, now: nowDate, dryRun });
    const retention = summarizeRetention(retentionRaw);
    let support = { state: dryRun ? 'dry_run' : 'not_configured', purged: 0 };
    if (!dryRun) {
      try { support = await purgeExpiredConversations(sql, { env, now: nowDate }); }
      catch (err) { support = { state: 'not_checked', purged: 0, reason: loggedFailure('maintenance-tick', err, 'support-purge-failed') }; }
    }
    const hotRowSlim = await slimHotRows({ sql, env, now: nowDate, dryRun, ...slimOpts });
    const anyFailed = retention.status !== 'PASSED' || hotRowSlim.status !== 'PASSED' || support.state === 'not_checked';
    const anyCapped = (retentionRaw.results || []).some((r) => r.deletedRows >= maxRowsPerTable);
    const summary = { ran: true, status: retention.status === 'BLOCKED' ? 'BLOCKED' : (anyFailed ? 'NOT CHECKED' : 'PASSED'), retention, support, hotRowSlim };
    try { await finishRun(sql, MAINTENANCE_JOB, { status: anyFailed ? 'error' : (anyCapped ? 'partial' : 'ok'), detail: summary, now: new Date() }); }
    catch (err) { loggedFailure('maintenance-tick', err, 'finish-run-record-failed'); }
    return summary;
  } catch (err) {
    return { ran: false, status: 'NOT CHECKED', reason: loggedFailure('maintenance-tick', err, 'maintenance-tick-failed') };
  }
}

module.exports = {
  MAINTENANCE_JOB, MERJAX_SUPERSEDE_LOOKBACK_DAYS, SCAN_QUEUE_MIN_DAYS, RETENTION_POLICY,
  DEFAULT_SLIM_AGE_DAYS, DEFAULT_SLIM_BATCH, DEFAULT_TMP_MAX_AGE_MS,
  DEFAULT_TELEMETRY_MAX_BYTES, DEFAULT_TELEMETRY_BACKUPS, slimHotRows, runMaintenanceTick,
};
