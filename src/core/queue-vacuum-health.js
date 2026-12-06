'use strict';

/**
 * PostgreSQL queue vacuum health monitor and hot-table archival planner
 * for `scan_queue` (GT-F.121 / Research A3).
 * Three-state honesty: returns `NOT CHECKED` on missing/non-finite/unreadable inputs.
 */

const PG_IDENTIFIER_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const FINISHED_STATUSES = Object.freeze(['completed', 'failed', 'cancelled']);
const DEFAULT_THRESHOLDS = Object.freeze({
  maxDeadRatio: 0.2,
  minDeadTuplesForRatio: 1000,
  maxIdleInTxSec: 300,
  maxVacuumAgeMs: 24 * 60 * 60 * 1000,
});
const MIN_IDLE_TIMEOUT_MS = 1000;
const MAX_IDLE_TIMEOUT_MS = 3600000;
const MIN_BATCH_LIMIT = 1;
const MAX_BATCH_LIMIT = 5000;

const isValidPgIdentifier = (name) => typeof name === 'string' && PG_IDENTIFIER_RE.test(name);
const isNonNegFinite = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isPosFinite = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

function parseTimestampMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  }
  return null;
}

function resolveThresholds(raw) {
  if (raw === undefined) return { ok: true, value: DEFAULT_THRESHOLDS };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'thresholds must be a plain object' };
  }
  const m = { ...DEFAULT_THRESHOLDS, ...raw };
  const ok = isPosFinite(m.maxDeadRatio) && m.maxDeadRatio <= 1
    && isNonNegFinite(m.minDeadTuplesForRatio)
    && isPosFinite(m.maxIdleInTxSec)
    && isPosFinite(m.maxVacuumAgeMs);
  return ok ? { ok: true, value: m } : { ok: false, reason: 'thresholds contain invalid values' };
}

function notCheckedHealth(reason, deadRatio = null) {
  return {
    status: 'NOT CHECKED', deadRatio, violations: [], reason,
    recommendations: [`Restore readable pg_stat_user_tables / pg_stat_activity telemetry (${reason}).`],
  };
}

function collectHealthViolations(metrics, nowMs, lastVacuumMs, limits) {
  const violations = [];
  const recommendations = [];
  const deadRatio = metrics.deadTuples / Math.max(1, metrics.liveTuples + metrics.deadTuples);

  if (metrics.deadTuples >= limits.minDeadTuplesForRatio && deadRatio >= limits.maxDeadRatio) {
    violations.push({
      checkId: 'queue_dead_tuple_bloat',
      severity: 'error',
      actual: deadRatio,
      threshold: limits.maxDeadRatio,
      message: `Dead-tuple ratio ${(deadRatio * 100).toFixed(1)}% (${metrics.deadTuples} dead tuples) >= ${(limits.maxDeadRatio * 100).toFixed(1)}%`,
    });
    recommendations.push('Archive finished rows out of the hot queue table and set autovacuum_vacuum_scale_factor = 0.05.');
  }
  if (metrics.oldestIdleInTxSec >= limits.maxIdleInTxSec) {
    violations.push({
      checkId: 'queue_idle_in_tx_horizon',
      severity: 'error',
      actual: metrics.oldestIdleInTxSec,
      threshold: limits.maxIdleInTxSec,
      message: `Oldest idle-in-transaction (${metrics.oldestIdleInTxSec}s) blocks autovacuum xmin horizon (limit ${limits.maxIdleInTxSec}s)`,
    });
    recommendations.push('Enforce idle_in_transaction_session_timeout on the app role and keep reporting queries off the queue hot path.');
  }
  if (metrics.deadTuples > 0 && lastVacuumMs !== null) {
    const ageMs = nowMs - lastVacuumMs;
    if (ageMs > limits.maxVacuumAgeMs) {
      violations.push({
        checkId: 'queue_stale_autovacuum',
        severity: 'error',
        actual: ageMs,
        threshold: limits.maxVacuumAgeMs,
        message: `Last autovacuum was ${Math.round(ageMs / 60000)}m ago with ${metrics.deadTuples} dead tuples (limit ${Math.round(limits.maxVacuumAgeMs / 60000)}m)`,
      });
      recommendations.push('Inspect autovacuum workers and run VACUUM (ANALYZE) after clearing xmin horizon blockers.');
    }
  }
  return { deadRatio, violations, recommendations };
}

function evaluateQueueVacuumHealth(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return notCheckedHealth('metrics input is missing or not an object');
  }
  const { liveTuples, deadTuples, lastAutovacuumAt, oldestIdleInTxSec, now, thresholds } = input;
  if (!isNonNegFinite(liveTuples) || !isNonNegFinite(deadTuples)) {
    return notCheckedHealth('liveTuples and deadTuples must be non-negative finite numbers');
  }
  if (!isNonNegFinite(oldestIdleInTxSec)) {
    return notCheckedHealth('oldestIdleInTxSec must be a non-negative finite number');
  }
  const nowMs = now === undefined ? Date.now() : parseTimestampMs(now);
  if (nowMs === null) return notCheckedHealth('now timestamp is unreadable');
  const resolved = resolveThresholds(thresholds);
  if (!resolved.ok) return notCheckedHealth(resolved.reason);

  const hasVacuum = lastAutovacuumAt !== undefined && lastAutovacuumAt !== null;
  const lastVacuumMs = hasVacuum ? parseTimestampMs(lastAutovacuumAt) : null;
  if (hasVacuum && lastVacuumMs === null) {
    return notCheckedHealth('lastAutovacuumAt timestamp is unreadable');
  }

  const evaluated = collectHealthViolations(
    { liveTuples, deadTuples, oldestIdleInTxSec },
    nowMs,
    lastVacuumMs,
    resolved.value,
  );
  if (deadTuples > 0 && lastVacuumMs === null && evaluated.violations.length === 0) {
    return notCheckedHealth('lastAutovacuumAt is missing while deadTuples > 0', evaluated.deadRatio);
  }
  return {
    status: evaluated.violations.length > 0 ? 'BLOCKED' : 'PASSED',
    deadRatio: evaluated.deadRatio,
    violations: evaluated.violations,
    recommendations: evaluated.recommendations,
  };
}

function buildQueueVacuumHardeningPlan({
  tableName = 'scan_queue',
  archiveTable = 'scan_queue_archive',
  idleInTxTimeoutMs = 60000,
  roleName,
} = {}) {
  if (!isValidPgIdentifier(tableName)) throw new Error('Invalid PostgreSQL identifier for tableName');
  if (!isValidPgIdentifier(archiveTable)) throw new Error('Invalid PostgreSQL identifier for archiveTable');
  if (tableName === archiveTable) throw new Error('archiveTable must differ from tableName');
  if (roleName !== undefined && !isValidPgIdentifier(roleName)) {
    throw new Error('Invalid PostgreSQL identifier for roleName');
  }
  if (!Number.isInteger(idleInTxTimeoutMs) || idleInTxTimeoutMs < MIN_IDLE_TIMEOUT_MS || idleInTxTimeoutMs > MAX_IDLE_TIMEOUT_MS) {
    throw new Error(`idleInTxTimeoutMs must be an integer between ${MIN_IDLE_TIMEOUT_MS} and ${MAX_IDLE_TIMEOUT_MS}`);
  }

  const indexName = `idx_${tableName.slice(0, 51)}_pending`;
  const partialIndex = {
    operation: 'partial-index', indexName, table: tableName,
    columns: ['created_at', 'id'], predicate: "status = 'pending'",
    concurrently: true, ifNotExists: true,
  };
  const autovacuumTuning = {
    operation: 'autovacuum-tuning', table: tableName,
    settings: { autovacuum_vacuum_scale_factor: 0.05, autovacuum_analyze_scale_factor: 0.02 },
  };
  const archiveTableSpec = {
    operation: 'archive-table', archiveTable, likeTable: tableName,
    including: ['DEFAULTS', 'CONSTRAINTS'], ifNotExists: true,
  };
  const idleInTxTimeout = {
    operation: 'idle-in-tx-timeout', scope: roleName ? 'role' : 'session',
    roleName: roleName || null, setting: 'idle_in_transaction_session_timeout',
    timeoutMs: idleInTxTimeoutMs,
  };
  const operations = [partialIndex, autovacuumTuning, archiveTableSpec, idleInTxTimeout];

  return {
    tableName, archiveTable, idleInTxTimeoutMs, indexName,
    migrationHome: 'website/migrations/schema/',
    partialIndex, autovacuumTuning, archiveTableSpec, idleInTxTimeout, operations,
  };
}

function buildArchivalSql(tableName, archiveTable) {
  return [
    'WITH moved AS (',
    `  DELETE FROM ${tableName}`,
    '  WHERE id IN (',
    `    SELECT id FROM ${tableName}`,
    "    WHERE status IN ('completed', 'failed', 'cancelled')",
    '      AND completed_at < NOW() - make_interval(hours => $1)',
    '    ORDER BY completed_at ASC, id ASC',
    '    LIMIT $2',
    '    FOR UPDATE SKIP LOCKED',
    '  )',
    '  RETURNING *',
    ')',
    `INSERT INTO ${archiveTable}`,
    'SELECT * FROM moved',
    'ON CONFLICT (id) DO NOTHING;',
  ].join('\n');
}

function notCheckedArchivalPlan(reason) {
  return {
    status: 'NOT CHECKED', reason, eligibleStatuses: FINISHED_STATUSES,
    totalBatches: 0, batchLimit: null, requiresArchival: false, sql: null, params: [],
  };
}

function planHotRowArchivalBatch(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return notCheckedArchivalPlan('archival input is missing or not an object');
  }
  const {
    finishedCount,
    olderThanHours = 24,
    batchLimit = 500,
    tableName = 'scan_queue',
    archiveTable = 'scan_queue_archive',
  } = input;

  if (!Number.isInteger(finishedCount) || finishedCount < 0) {
    return notCheckedArchivalPlan('finishedCount must be a non-negative integer');
  }
  if (!isPosFinite(olderThanHours)) {
    return notCheckedArchivalPlan('olderThanHours must be a positive finite number');
  }
  if (typeof batchLimit !== 'number' || !Number.isFinite(batchLimit)) {
    return notCheckedArchivalPlan('batchLimit must be a finite number');
  }
  if (!isValidPgIdentifier(tableName) || !isValidPgIdentifier(archiveTable) || tableName === archiveTable) {
    return notCheckedArchivalPlan('tableName and archiveTable must be distinct valid PostgreSQL identifiers');
  }

  const clampedLimit = Math.min(MAX_BATCH_LIMIT, Math.max(MIN_BATCH_LIMIT, Math.floor(batchLimit)));
  const totalBatches = finishedCount === 0 ? 0 : Math.ceil(finishedCount / clampedLimit);
  return {
    status: 'PASSED', tableName, archiveTable, eligibleStatuses: FINISHED_STATUSES,
    finishedCount, olderThanHours, batchLimit: clampedLimit, totalBatches,
    firstBatchSize: finishedCount === 0 ? 0 : Math.min(finishedCount, clampedLimit),
    lastBatchSize: finishedCount === 0 ? 0 : ((finishedCount - 1) % clampedLimit) + 1,
    requiresArchival: finishedCount > 0, lockStrategy: 'FOR UPDATE SKIP LOCKED',
    sql: buildArchivalSql(tableName, archiveTable), params: [olderThanHours, clampedLimit],
  };
}

module.exports = {
  DEFAULT_THRESHOLDS,
  FINISHED_STATUSES,
  isValidPgIdentifier,
  evaluateQueueVacuumHealth,
  buildQueueVacuumHardeningPlan,
  planHotRowArchivalBatch,
};
