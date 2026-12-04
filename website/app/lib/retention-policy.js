'use strict';
/**
 * Single retention policy definition and bounded dry-run/live purge planner (GT-4.1).
 * Three states: PASSED (valid/completed), BLOCKED (floor/cap/identifier violation),
 * NOT CHECKED (unreadable policy/timestamp, missing SQL client, or query failure).
 */

const DAY_MS = 86_400_000;
const MAX_ROWS_MIN = 1;
const MAX_ROWS_MAX = 10_000;
const DEFAULT_MAX_ROWS = 1_000;
const IDENTIFIER_RE = /^[a-z][a-z0-9_]{0,62}$/;

const deepFreeze = (obj) => {
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') Object.freeze(val);
  }
  return Object.freeze(obj);
};

const RETENTION_POLICY = deepFreeze({
  scan_results_hot: { table: 'scans', idColumn: 'id', timestampColumn: 'completed_at', days: 30, minDays: 7 },
  scan_queue_finished: { table: 'scan_queue', idColumn: 'id', timestampColumn: 'completed_at', days: 14, minDays: 8 },
  usage_events_raw: { table: 'usage_events', idColumn: 'id', timestampColumn: 'occurred_at', days: 90, minDays: 30 },
  admin_sessions_expired: { table: 'admin_sessions', idColumn: 'jti', timestampColumn: 'expires_at', days: 7, minDays: 1 },
  audit_logs: { table: 'audit_log', idColumn: 'id', timestampColumn: 'created_at', days: 365, minDays: 365 },
  webhook_deliveries: { table: 'webhook_deliveries', idColumn: 'id', timestampColumn: 'created_at', days: 30, minDays: 7 },
  telemetry_jsonl: { table: 'telemetry_jsonl', idColumn: 'id', timestampColumn: 'recorded_at', days: 30, minDays: 7 },
});

const isValidIdentifier = (v) => typeof v === 'string' && IDENTIFIER_RE.test(v);

const formatSql = (table, idColumn, timestampColumn) => ({
  countSql: `SELECT COUNT(*)::int AS eligible FROM ${table} WHERE ${timestampColumn} < $1`,
  deleteSql: `DELETE FROM ${table} WHERE ${idColumn} IN (`
    + `SELECT ${idColumn} FROM ${table} WHERE ${timestampColumn} < $1 `
    + `ORDER BY ${timestampColumn} ASC LIMIT $2 FOR UPDATE SKIP LOCKED)`,
});

function parseNow(now) {
  if (now === undefined) return new Date();
  if (now === null || typeof now === 'boolean') return null;
  if (now instanceof Date) return Number.isFinite(now.getTime()) ? new Date(now.getTime()) : null;
  if (typeof now === 'number') return Number.isFinite(now) ? new Date(now) : null;
  if (typeof now === 'string' && now.trim().length > 0) {
    const parsed = new Date(now);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  }
  return null;
}

function resolveBaselineFloor(dataClass, table) {
  let floor = 1;
  const direct = Object.prototype.hasOwnProperty.call(RETENTION_POLICY, dataClass) ? RETENTION_POLICY[dataClass] : null;
  if (direct && direct.minDays > floor) floor = direct.minDays;
  for (const rule of Object.values(RETENTION_POLICY)) {
    if (rule.table === table && rule.minDays > floor) floor = rule.minDays;
  }
  return floor;
}

function resolveTargetClasses(policy, tables) {
  const allKeys = Object.keys(policy).sort();
  if (tables === undefined) return { ok: true, classes: allKeys };
  if (!Array.isArray(tables) || tables.length === 0) {
    return { ok: false, status: 'NOT CHECKED', reason: 'invalid-tables-filter' };
  }
  const picked = new Set();
  for (const raw of tables) {
    if (!isValidIdentifier(raw)) {
      return { ok: false, status: 'BLOCKED', reason: `invalid-table-identifier:${String(raw)}` };
    }
    if (Object.prototype.hasOwnProperty.call(policy, raw)) {
      picked.add(raw);
      continue;
    }
    const byTable = allKeys.find((k) => policy[k] && policy[k].table === raw);
    if (!byTable) return { ok: false, status: 'NOT CHECKED', reason: `unknown-table:${raw}` };
    picked.add(byTable);
  }
  return { ok: true, classes: [...picked].sort() };
}

function buildStatement(dataClass, entry, nowMs, maxRowsPerTable) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { status: 'NOT CHECKED', reason: `unreadable-policy-entry:${dataClass}` };
  }
  const table = entry.table;
  const idColumn = entry.idColumn === undefined ? 'id' : entry.idColumn;
  const timestampColumn = entry.timestampColumn;
  if (!isValidIdentifier(table) || !isValidIdentifier(idColumn) || !isValidIdentifier(timestampColumn)) {
    return { status: 'BLOCKED', violation: `${dataClass}: unsafe SQL identifier` };
  }
  if (!Number.isInteger(entry.days)) {
    return { status: 'NOT CHECKED', reason: `invalid-retention-days:${dataClass}` };
  }
  if (entry.minDays !== undefined && (!Number.isInteger(entry.minDays) || entry.minDays < 1)) {
    return { status: 'NOT CHECKED', reason: `invalid-min-days:${dataClass}` };
  }
  const minDays = Math.max(resolveBaselineFloor(dataClass, table), entry.minDays || 1);
  if (entry.days < minDays) {
    return { status: 'BLOCKED', violation: `${dataClass}: retention ${entry.days}d violates minimum floor ${minDays}d` };
  }
  const cutoffIso = new Date(nowMs - entry.days * DAY_MS).toISOString();
  const { countSql, deleteSql } = formatSql(table, idColumn, timestampColumn);
  return {
    status: 'PASSED',
    statement: {
      dataClass, table, idColumn, timestampColumn, days: entry.days, minDays, cutoffIso,
      maxRows: maxRowsPerTable, countSql, countParams: [cutoffIso], deleteSql, params: [cutoffIso, maxRowsPerTable],
    },
  };
}

function planRetentionPurge(opts = {}) {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    return { status: 'NOT CHECKED', reason: 'invalid-options', statements: [], violations: [] };
  }
  const { policy = RETENTION_POLICY, now, maxRowsPerTable = DEFAULT_MAX_ROWS, tables } = opts;
  const nowDate = parseNow(now);
  if (!nowDate) return { status: 'NOT CHECKED', reason: 'invalid-now-timestamp', statements: [], violations: [] };
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) || Object.keys(policy).length === 0) {
    return { status: 'NOT CHECKED', reason: 'unreadable-policy', statements: [], violations: [] };
  }
  if (!Number.isInteger(maxRowsPerTable) || maxRowsPerTable < MAX_ROWS_MIN || maxRowsPerTable > MAX_ROWS_MAX) {
    return {
      status: 'BLOCKED',
      reason: `maxRowsPerTable must be an integer between ${MAX_ROWS_MIN} and ${MAX_ROWS_MAX}`,
      statements: [],
      violations: [`maxRowsPerTable out of bounds (${String(maxRowsPerTable)})`],
    };
  }
  const targets = resolveTargetClasses(policy, tables);
  if (!targets.ok) {
    return { status: targets.status, reason: targets.reason, statements: [], violations: targets.status === 'BLOCKED' ? [targets.reason] : [] };
  }
  const statements = [];
  const violations = [];
  for (const dataClass of targets.classes) {
    const built = buildStatement(dataClass, policy[dataClass], nowDate.getTime(), maxRowsPerTable);
    if (built.status === 'NOT CHECKED') return { status: 'NOT CHECKED', reason: built.reason, statements: [], violations: [] };
    if (built.status === 'BLOCKED') violations.push(built.violation);
    else statements.push(built.statement);
  }
  if (violations.length > 0) return { status: 'BLOCKED', reason: 'retention-floor-violation', statements: [], violations };
  return { status: 'PASSED', nowIso: nowDate.toISOString(), maxRowsPerTable, statements, violations: [] };
}

const runQuery = (sql, text, params) => (typeof sql === 'function' ? sql(text, params) : sql.query(text, params));

function parseNonNegInt(raw) {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return null;
  const num = Number(raw);
  return Number.isInteger(num) && num >= 0 ? num : null;
}

function extractCount(res, isDryRun) {
  if (typeof res === 'number') return parseNonNegInt(res);
  const rows = Array.isArray(res) ? res : (res && Array.isArray(res.rows) ? res.rows : null);
  if (!isDryRun && res && typeof res.rowCount === 'number') return parseNonNegInt(res.rowCount);
  if (rows && rows.length > 0 && rows[0] && typeof rows[0] === 'object') {
    const raw = isDryRun ? (rows[0].eligible ?? rows[0].count) : (rows[0].deleted ?? rows[0].count);
    const parsed = parseNonNegInt(raw);
    if (parsed !== null) return parsed;
  }
  return !isDryRun && rows ? rows.length : null;
}

function isValidStatement(stmt) {
  if (!stmt || typeof stmt !== 'object') return false;
  if (!isValidIdentifier(stmt.table) || !isValidIdentifier(stmt.idColumn) || !isValidIdentifier(stmt.timestampColumn)) return false;
  const expected = formatSql(stmt.table, stmt.idColumn, stmt.timestampColumn);
  return (
    stmt.countSql === expected.countSql
    && stmt.deleteSql === expected.deleteSql
    && Array.isArray(stmt.countParams) && stmt.countParams.length === 1
    && Array.isArray(stmt.params) && stmt.params.length === 2
    && Number.isInteger(stmt.maxRows) && stmt.maxRows >= MAX_ROWS_MIN && stmt.maxRows <= MAX_ROWS_MAX
  );
}

const emptyReceipt = (status, dryRun, reason, extra = {}) => ({
  status, dryRun, reason, ...extra, results: [], totalDeleted: 0, totalWouldDelete: 0,
});

async function executeStatement(sql, stmt, dryRun) {
  const base = { dataClass: stmt.dataClass, table: stmt.table, cutoffIso: stmt.cutoffIso };
  try {
    const res = dryRun
      ? await runQuery(sql, stmt.countSql, stmt.countParams)
      : await runQuery(sql, stmt.deleteSql, stmt.params);
    const count = extractCount(res, dryRun);
    if (count === null) {
      return { ...base, status: 'NOT CHECKED', deletedRows: 0, wouldDeleteRows: 0, error: 'unreadable-query-result' };
    }
    return {
      ...base, status: 'PASSED', deletedRows: dryRun ? 0 : count,
      wouldDeleteRows: count, cappedWouldDeleteRows: Math.min(count, stmt.maxRows),
    };
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    return { ...base, status: 'NOT CHECKED', deletedRows: 0, wouldDeleteRows: 0, error: msg };
  }
}

async function executeRetentionPurge(opts = {}) {
  const dryRun = opts && opts.dryRun !== undefined ? opts.dryRun : true;
  if (typeof dryRun !== 'boolean') return emptyReceipt('NOT CHECKED', true, 'invalid-dry-run-flag');
  const { sql, plan } = opts || {};
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.statements)) {
    return emptyReceipt('NOT CHECKED', dryRun, 'invalid-plan');
  }
  if (plan.status === 'BLOCKED') {
    return emptyReceipt('BLOCKED', dryRun, plan.reason || 'plan-blocked', { violations: plan.violations || [] });
  }
  if (plan.status !== 'PASSED') return emptyReceipt('NOT CHECKED', dryRun, plan.reason || 'plan-not-checked');
  if (!sql || (typeof sql !== 'function' && typeof sql.query !== 'function')) {
    return emptyReceipt('NOT CHECKED', dryRun, 'sql-unavailable');
  }
  if (!plan.statements.every(isValidStatement)) return emptyReceipt('BLOCKED', dryRun, 'invalid-plan-statement');
  const results = [];
  let totalDeleted = 0;
  let totalWouldDelete = 0;
  let hasError = false;
  for (const stmt of plan.statements) {
    const entry = await executeStatement(sql, stmt, dryRun);
    if (entry.status !== 'PASSED') hasError = true;
    totalDeleted += entry.deletedRows;
    totalWouldDelete += entry.wouldDeleteRows;
    results.push(entry);
  }
  return {
    status: hasError ? 'NOT CHECKED' : 'PASSED',
    ...(hasError ? { reason: 'sql-execution-failed' } : {}),
    dryRun, results, totalDeleted, totalWouldDelete,
  };
}

module.exports = {
  RETENTION_POLICY, MAX_ROWS_MIN, MAX_ROWS_MAX, DEFAULT_MAX_ROWS,
  planRetentionPurge, executeRetentionPurge,
};
