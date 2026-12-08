'use strict';

/**
 * Hosted PostgreSQL vacuum health and hot-table archival reader for `scan_queue`
 * (GT-F.121 / Research A3).
 *
 * Wires `src/core/queue-vacuum-health.js` directly into live PostgreSQL telemetry
 * (`pg_stat_user_tables`, `pg_stat_activity`, and finished-row archival counts).
 * Three-state honesty: unreadable or missing telemetry always returns
 * `{ checked: false, status: 'NOT CHECKED' }`, never a synthetic pass.
 */

const {
  DEFAULT_THRESHOLDS,
  FINISHED_STATUSES,
  isValidPgIdentifier,
  evaluateQueueVacuumHealth,
  buildQueueVacuumHardeningPlan,
  planHotRowArchivalBatch,
} = require('../../../src/core/queue-vacuum-health');
const {
  MIN_ARCHIVE_AGE_HOURS,
  DEFAULT_ARCHIVE_BATCH_LIMIT,
  MAX_ARCHIVE_BATCH_LIMIT,
  archiveFinishedScanQueueRows,
} = require('./scan-queue-archive');

const DEFAULT_TABLE_NAME = 'scan_queue';
const DEFAULT_ARCHIVE_TABLE = 'scan_queue_archive';
const DEFAULT_OLDER_THAN_HOURS = 24;
const DEFAULT_BATCH_LIMIT = 500;

function notCheckedResult(reason) {
  return {
    checked: false,
    status: 'NOT CHECKED',
    deadRatio: null,
    liveTuples: null,
    deadTuples: null,
    oldestIdleInTxSec: null,
    lastAutovacuumAt: null,
    violations: [],
    recommendations: [`Restore readable PostgreSQL queue vacuum telemetry (${reason}).`],
    reason,
    archival: null,
  };
}

function toOptionalNumber(raw) {
  if (raw === null || raw === undefined || raw === '') return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

function toIsoOrNull(raw) {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.toISOString() : null;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Read live `scan_queue` vacuum telemetry and hot-row archival batch plan from
 * PostgreSQL and judge them with `evaluateQueueVacuumHealth` + `planHotRowArchivalBatch`.
 *
 * @param {Function|null|undefined} sql tagged-template SQL function
 * @param {Object} [opts]
 * @param {string} [opts.tableName='scan_queue']
 * @param {string} [opts.archiveTable='scan_queue_archive']
 * @param {number} [opts.olderThanHours=24]
 * @param {number} [opts.batchLimit=500]
 * @param {{checked?:boolean, seconds?:number}} [opts.oldestTransaction]
 * @param {Object} [opts.thresholds]
 * @param {number|string|Date} [opts.now]
 */
async function readQueueVacuumHealth(sql, opts = {}) {
  if (typeof sql !== 'function') {
    return notCheckedResult('not checked: no database connection');
  }
  const tableName = opts.tableName || DEFAULT_TABLE_NAME;
  const archiveTable = opts.archiveTable || DEFAULT_ARCHIVE_TABLE;
  const olderThanHours = opts.olderThanHours === undefined ? DEFAULT_OLDER_THAN_HOURS : opts.olderThanHours;
  const batchLimit = opts.batchLimit === undefined ? DEFAULT_BATCH_LIMIT : opts.batchLimit;

  if (!isValidPgIdentifier(tableName) || !isValidPgIdentifier(archiveTable) || tableName === archiveTable) {
    return notCheckedResult('not checked: invalid queue table identifier');
  }
  if (typeof olderThanHours !== 'number' || !Number.isFinite(olderThanHours) || olderThanHours <= 0) {
    return notCheckedResult('not checked: invalid archival horizon');
  }

  try {
    const reuseTxAge = Boolean(
      opts.oldestTransaction
      && opts.oldestTransaction.checked === true
      && typeof opts.oldestTransaction.seconds === 'number'
      && Number.isFinite(opts.oldestTransaction.seconds)
      && opts.oldestTransaction.seconds >= 0,
    );

    const [statRows, txRows, archivalRows] = await Promise.all([
      sql`
        SELECT
          COALESCE(n_live_tup, 0)::bigint AS live_tuples,
          COALESCE(n_dead_tup, 0)::bigint AS dead_tuples,
          COALESCE(last_autovacuum, last_vacuum) AS last_autovacuum_at
        FROM pg_stat_user_tables
        WHERE schemaname = current_schema()
          AND relname = ${tableName}
        LIMIT 1
      `,
      reuseTxAge
        ? Promise.resolve([{ oldest_idle_in_tx_sec: opts.oldestTransaction.seconds }])
        : sql`
            SELECT COALESCE(
              MAX(EXTRACT(EPOCH FROM (NOW() - xact_start))),
              0
            )::float8 AS oldest_idle_in_tx_sec
            FROM pg_stat_activity
            WHERE state <> 'idle'
              AND xact_start IS NOT NULL
              AND pid <> pg_backend_pid()
          `,
      sql`
        SELECT COUNT(*)::int AS finished_count
        FROM scan_queue
        WHERE status IN ('done', 'dead', 'not_checked')
          AND completed_at IS NOT NULL
          AND completed_at < NOW() - make_interval(hours => ${olderThanHours}::int)
      `,
    ]);

    const statRow = Array.isArray(statRows) && statRows.length > 0 ? statRows[0] : null;
    const txRow = Array.isArray(txRows) && txRows.length > 0 ? txRows[0] : null;
    if (!statRow || !txRow) {
      return notCheckedResult('not checked: pg_stat_user_tables returned no row for scan_queue');
    }

    const liveTuples = toOptionalNumber(statRow.live_tuples);
    const deadTuples = toOptionalNumber(statRow.dead_tuples);
    const oldestIdleInTxSec = toOptionalNumber(txRow.oldest_idle_in_tx_sec);
    const lastAutovacuumAt = toIsoOrNull(statRow.last_autovacuum_at);

    const evaluation = evaluateQueueVacuumHealth({
      liveTuples,
      deadTuples,
      lastAutovacuumAt,
      oldestIdleInTxSec: Number.isFinite(oldestIdleInTxSec) ? Math.max(0, Math.round(oldestIdleInTxSec)) : NaN,
      now: opts.now,
      thresholds: opts.thresholds,
    });

    const archRow = Array.isArray(archivalRows) && archivalRows.length > 0 ? archivalRows[0] : null;
    const finishedCount = archRow && archRow.finished_count !== undefined && archRow.finished_count !== null
      ? Number(archRow.finished_count)
      : NaN;
    const archival = Number.isInteger(finishedCount) && finishedCount >= 0
      ? planHotRowArchivalBatch({ finishedCount, olderThanHours, batchLimit, tableName, archiveTable })
      : planHotRowArchivalBatch({ finishedCount: NaN, olderThanHours, batchLimit, tableName, archiveTable });

    return {
      checked: evaluation.status !== 'NOT CHECKED',
      status: evaluation.status,
      deadRatio: evaluation.deadRatio,
      liveTuples: Number.isFinite(liveTuples) ? liveTuples : null,
      deadTuples: Number.isFinite(deadTuples) ? deadTuples : null,
      oldestIdleInTxSec: Number.isFinite(oldestIdleInTxSec) ? Math.max(0, Math.round(oldestIdleInTxSec)) : null,
      lastAutovacuumAt,
      violations: evaluation.violations,
      recommendations: evaluation.recommendations,
      ...(evaluation.reason ? { reason: evaluation.reason } : {}),
      archival: {
        status: archival.status,
        finishedCount: archival.finishedCount ?? null,
        totalBatches: archival.totalBatches,
        batchLimit: archival.batchLimit,
        requiresArchival: archival.requiresArchival,
        lockStrategy: archival.lockStrategy || null,
      },
    };
  } catch (err) { // error-ok — never leak raw DB errors into public status responses
    console.warn('[scan-queue-health] vacuum telemetry read failed:', err && err.message ? err.message : err);
    return notCheckedResult('not checked: queue vacuum telemetry unavailable');
  }
}

module.exports = {
  DEFAULT_THRESHOLDS,
  FINISHED_STATUSES,
  MIN_ARCHIVE_AGE_HOURS,
  DEFAULT_ARCHIVE_BATCH_LIMIT,
  MAX_ARCHIVE_BATCH_LIMIT,
  readQueueVacuumHealth,
  archiveFinishedScanQueueRows,
  evaluateQueueVacuumHealth,
  buildQueueVacuumHardeningPlan,
  planHotRowArchivalBatch,
};
