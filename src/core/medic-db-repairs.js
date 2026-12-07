'use strict';
/**
 * GateTest medic Rung (b) — strictly bounded, idempotent, allow-listed DB repairs.
 *
 * Aligns with docs/ops/MEDIC.md:
 *   - Allowlist-only: never accepts arbitrary SQL; every repair is a fixed,
 *     parameterized, idempotent statement capped by LIMIT $maxRows.
 *   - Hard row ceiling: MAX_ROWS_PER_ACTION (50) cannot be exceeded.
 *   - Cooldown-gated: live mutations cannot repeat for the same action within
 *     cooldownMs; dryRun inspects affected count without mutating or tripping cooldown.
 *   - Three-state honesty: missing or failing DB returns status 'not_checked'
 *     with checked: false — never a silent pass.
 */

const MAX_ROWS_PER_ACTION = 50;
const DEFAULT_MAX_ROWS = 25;
const DEFAULT_COOLDOWN_MS = 300_000;
const DEFAULT_STALE_MS = 180_000;
const DEFAULT_MAX_ATTEMPTS = 5;

function resolveNowMs(now) {
  if (now === undefined || now === null) return Date.now();
  if (now instanceof Date) {
    const ms = now.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof now === 'number') return Number.isFinite(now) ? now : null;
  if (typeof now === 'string') {
    const ms = Date.parse(now);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function readCooldownMs(cooldownState, action) {
  if (!cooldownState || typeof cooldownState !== 'object') return null;
  const raw = cooldownState instanceof Map
    ? cooldownState.get(action)
    : (Object.prototype.hasOwnProperty.call(cooldownState, action) ? cooldownState[action] : undefined);
  if (raw === undefined || raw === null) return null;
  return resolveNowMs(raw);
}

function writeCooldownMs(cooldownState, action, nowMs) {
  if (!cooldownState || typeof cooldownState !== 'object') return;
  if (cooldownState instanceof Map) {
    cooldownState.set(action, nowMs);
  } else {
    cooldownState[action] = nowMs;
  }
}

function buildReceipt({ action, status, dryRun, maxRows, affectedRows, nowMs, reason }) {
  const receipt = {
    rung: 'b',
    action,
    status,
    dryRun: Boolean(dryRun),
    maxRows,
    maxAllowed: MAX_ROWS_PER_ACTION,
    affectedRows,
    executedAt: new Date(nowMs).toISOString(),
  };
  if (reason) receipt.reason = reason;
  return Object.freeze(receipt);
}

const MEDIC_DB_REPAIR_ACTIONS = Object.freeze({
  reclaim_expired_scan_slots: Object.freeze({
    id: 'reclaim_expired_scan_slots',
    rung: 'b',
    table: 'scan_slots',
    idempotent: true,
    maxRowsCeiling: MAX_ROWS_PER_ACTION,
    description: 'Release scan_slots rows whose claimed_at is stale past staleMs, bounded by LIMIT.',
    validateParams({ staleMs }) {
      return typeof staleMs === 'number' && Number.isFinite(staleMs) && staleMs > 0
        ? null
        : 'staleMs must be a positive finite number';
    },
    buildQuery({ nowMs, maxRows, staleMs, dryRun }) {
      const cutoffIso = new Date(nowMs - staleMs).toISOString();
      const text = dryRun
        ? 'SELECT COUNT(*)::int AS count FROM (SELECT 1 FROM scan_slots WHERE job_id IS NOT NULL AND claimed_at < $1 ORDER BY claimed_at ASC LIMIT $2) AS stale_slots'
        : 'WITH stale AS (SELECT slot FROM scan_slots WHERE job_id IS NOT NULL AND claimed_at < $1 ORDER BY claimed_at ASC LIMIT $2) UPDATE scan_slots SET job_id = NULL, attempts = NULL, claimed_at = NULL WHERE slot IN (SELECT slot FROM stale) RETURNING slot';
      return { text, params: [cutoffIso, maxRows] };
    },
  }),
  dead_letter_exhausted_scans: Object.freeze({
    id: 'dead_letter_exhausted_scans',
    rung: 'b',
    table: 'scan_queue',
    idempotent: true,
    maxRowsCeiling: MAX_ROWS_PER_ACTION,
    description: 'Move scan_queue rows with attempts >= maxAttempts stuck in running/failed to dead and release paired scan_slots, bounded by LIMIT.',
    validateParams({ maxAttempts }) {
      return Number.isInteger(maxAttempts) && maxAttempts >= 1
        ? null
        : 'maxAttempts must be a positive integer';
    },
    buildQuery({ maxRows, maxAttempts, dryRun }) {
      const text = dryRun
        ? "SELECT COUNT(*)::int AS count FROM (SELECT 1 FROM scan_queue WHERE status IN ('running', 'failed') AND attempts >= $1 ORDER BY id ASC LIMIT $2) AS exhausted_scans"
        : "WITH exhausted AS (SELECT id FROM scan_queue WHERE status IN ('running', 'failed') AND attempts >= $1 ORDER BY id ASC LIMIT $2), moved AS (UPDATE scan_queue SET status = 'dead', completed_at = NOW() WHERE id IN (SELECT id FROM exhausted) RETURNING id, attempts), released AS (UPDATE scan_slots s SET job_id = NULL, attempts = NULL, claimed_at = NULL FROM moved WHERE s.job_id = moved.id AND s.attempts = moved.attempts) SELECT id FROM moved";
      return { text, params: [maxAttempts, maxRows] };
    },
  }),
  prune_expired_admin_sessions: Object.freeze({
    id: 'prune_expired_admin_sessions',
    rung: 'b',
    table: 'admin_sessions',
    idempotent: true,
    maxRowsCeiling: MAX_ROWS_PER_ACTION,
    description: 'Delete expired admin_sessions rows (expires_at < now), bounded by LIMIT.',
    validateParams() {
      return null;
    },
    buildQuery({ nowMs, maxRows, dryRun }) {
      const nowIso = new Date(nowMs).toISOString();
      const text = dryRun
        ? 'SELECT COUNT(*)::int AS count FROM (SELECT 1 FROM admin_sessions WHERE expires_at < $1 ORDER BY expires_at ASC LIMIT $2) AS expired_sessions'
        : 'WITH expired AS (SELECT jti FROM admin_sessions WHERE expires_at < $1 ORDER BY expires_at ASC LIMIT $2) DELETE FROM admin_sessions WHERE jti IN (SELECT jti FROM expired) RETURNING jti';
      return { text, params: [nowIso, maxRows] };
    },
  }),
});

function listAllowedMedicDbRepairs() {
  return Object.freeze(Object.keys(MEDIC_DB_REPAIR_ACTIONS));
}

function createCooldownState() {
  return new Map();
}

async function runParameterizedSql(sql, text, params) {
  const executor = sql && typeof sql.query === 'function'
    ? (q, p) => sql.query(q, p)
    : (typeof sql === 'function' ? (q, p) => sql(q, p) : null);
  if (!executor) return { unavailable: true };
  try {
    const result = await executor(text, params);
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function extractAffectedRows(result, dryRun) {
  if (dryRun) {
    const rows = Array.isArray(result)
      ? result
      : (result && typeof result === 'object' && Array.isArray(result.rows) ? result.rows : null);
    if (!rows || rows.length === 0 || !rows[0] || typeof rows[0] !== 'object') return null;
    const raw = rows[0].count !== undefined ? rows[0].count : rows[0].affected;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : null;
  }
  if (Array.isArray(result)) return result.length;
  if (result && typeof result === 'object') {
    if (Number.isInteger(result.rowCount) && result.rowCount >= 0) return result.rowCount;
    if (Array.isArray(result.rows)) return result.rows.length;
  }
  return null;
}

function validateRepairRequest(input, nowMs) {
  const { action, maxRows, dryRun, cooldownState, cooldownMs, staleMs, maxAttempts } = input;
  const actionName = typeof action === 'string' ? action : null;
  if (!actionName || !Object.prototype.hasOwnProperty.call(MEDIC_DB_REPAIR_ACTIONS, actionName)) {
    const receipt = buildReceipt({ action: actionName, status: 'refused', dryRun, maxRows, affectedRows: 0, nowMs, reason: 'unlisted_action' });
    return { ok: false, response: { status: 'refused', checked: false, mutated: false, reason: 'unlisted_action', action: actionName, affectedRows: 0, receipt } };
  }
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > MAX_ROWS_PER_ACTION) {
    const receipt = buildReceipt({ action: actionName, status: 'refused', dryRun, maxRows, affectedRows: 0, nowMs, reason: 'bound_exceeded' });
    return { ok: false, response: { status: 'refused', checked: false, mutated: false, reason: 'bound_exceeded', action: actionName, maxRows, maxAllowed: MAX_ROWS_PER_ACTION, affectedRows: 0, receipt } };
  }
  const spec = MEDIC_DB_REPAIR_ACTIONS[actionName];
  const paramError = (typeof cooldownMs !== 'number' || !Number.isFinite(cooldownMs) || cooldownMs < 0)
    ? 'cooldownMs must be a non-negative finite number'
    : spec.validateParams({ staleMs, maxAttempts });
  if (paramError) {
    const receipt = buildReceipt({ action: actionName, status: 'refused', dryRun, maxRows, affectedRows: 0, nowMs, reason: 'invalid_parameter' });
    return { ok: false, response: { status: 'refused', checked: false, mutated: false, reason: 'invalid_parameter', detail: paramError, action: actionName, affectedRows: 0, receipt } };
  }
  if (!dryRun && cooldownMs > 0) {
    const lastRunMs = readCooldownMs(cooldownState, actionName);
    if (lastRunMs !== null && nowMs - lastRunMs < cooldownMs) {
      const retryAfterMs = Math.max(0, cooldownMs - (nowMs - lastRunMs));
      const receipt = buildReceipt({ action: actionName, status: 'cooldown_active', dryRun: false, maxRows, affectedRows: 0, nowMs, reason: 'cooldown_active' });
      return { ok: false, response: { status: 'cooldown_active', checked: false, mutated: false, reason: 'cooldown_active', action: actionName, retryAfterMs, affectedRows: 0, receipt } };
    }
  }
  return { ok: true, spec };
}

async function executeBoundedMedicRepair(options = {}) {
  const raw = options && typeof options === 'object' ? options : {};
  const input = {
    action: raw.action,
    sql: raw.sql,
    maxRows: raw.maxRows === undefined ? DEFAULT_MAX_ROWS : raw.maxRows,
    dryRun: Boolean(raw.dryRun),
    cooldownState: raw.cooldownState,
    cooldownMs: raw.cooldownMs === undefined ? DEFAULT_COOLDOWN_MS : raw.cooldownMs,
    staleMs: raw.staleMs === undefined ? DEFAULT_STALE_MS : raw.staleMs,
    maxAttempts: raw.maxAttempts === undefined ? DEFAULT_MAX_ATTEMPTS : raw.maxAttempts,
  };
  const nowMs = resolveNowMs(raw.now);
  if (nowMs === null) {
    return { status: 'refused', checked: false, mutated: false, reason: 'invalid_timestamp', action: typeof input.action === 'string' ? input.action : null, affectedRows: 0 };
  }
  const validated = validateRepairRequest(input, nowMs);
  if (!validated.ok) return validated.response;

  const query = validated.spec.buildQuery({
    nowMs,
    maxRows: input.maxRows,
    staleMs: input.staleMs,
    maxAttempts: input.maxAttempts,
    dryRun: input.dryRun,
  });
  const exec = await runParameterizedSql(input.sql, query.text, query.params);
  if (exec.unavailable || !exec.ok) {
    const reason = exec.unavailable ? 'sql_unavailable' : 'sql_error';
    const receipt = buildReceipt({ action: input.action, status: 'not_checked', dryRun: input.dryRun, maxRows: input.maxRows, affectedRows: 0, nowMs, reason });
    return { status: 'not_checked', checked: false, mutated: false, reason, ...(exec.error ? { error: exec.error } : {}), action: input.action, maxRows: input.maxRows, affectedRows: 0, receipt };
  }
  const affectedRows = extractAffectedRows(exec.result, input.dryRun);
  if (affectedRows === null) {
    const receipt = buildReceipt({ action: input.action, status: 'not_checked', dryRun: input.dryRun, maxRows: input.maxRows, affectedRows: 0, nowMs, reason: 'unreadable_result' });
    return { status: 'not_checked', checked: false, mutated: false, reason: 'unreadable_result', action: input.action, maxRows: input.maxRows, affectedRows: 0, receipt };
  }
  const status = input.dryRun ? 'dry_run' : 'repaired';
  if (!input.dryRun) writeCooldownMs(input.cooldownState, input.action, nowMs);
  const receipt = buildReceipt({ action: input.action, status, dryRun: input.dryRun, maxRows: input.maxRows, affectedRows, nowMs });
  return { status, checked: true, mutated: !input.dryRun, action: input.action, maxRows: input.maxRows, affectedRows, query, receipt };
}

module.exports = {
  MAX_ROWS_PER_ACTION,
  DEFAULT_MAX_ROWS,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_STALE_MS,
  DEFAULT_MAX_ATTEMPTS,
  MEDIC_DB_REPAIR_ACTIONS,
  listAllowedMedicDbRepairs,
  createCooldownState,
  executeBoundedMedicRepair,
};
