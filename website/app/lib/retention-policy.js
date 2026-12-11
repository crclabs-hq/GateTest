'use strict';
/**
 * Single retention policy definition and bounded dry-run/live purge planner (GT-4.1).
 * Three states: PASSED (valid/completed), BLOCKED (floor/cap/identifier/tamper violation),
 * NOT CHECKED (unreadable policy/timestamp, missing SQL client, or query failure).
 */

const { DEFAULT_RETENTION_YEARS: AUDIT_LOG_RETENTION_YEARS } = require('./audit-log-store');

const DAY_MS = 86_400_000;
const MAX_ROWS_MIN = 1;
const MAX_ROWS_MAX = 10_000;
const DEFAULT_MAX_ROWS = 1_000;
const MAX_RETENTION_DAYS = 36_500;
const MAX_FUTURE_SKEW_MS = 60_000;
const AUDIT_LOG_MIN_DAYS = AUDIT_LOG_RETENTION_YEARS * 365;
// Merjax re-asks supersede lookback (GATETEST_SUPERSEDE_LOOKBACK_MS = 7 days, as the Merjax lead stated it,
// 2026-11-23). If Merjax raises it, change this one constant: the floor and the load-time check follow.
const MERJAX_SUPERSEDE_LOOKBACK_DAYS = 7;
const SCAN_QUEUE_MARGIN_DAYS = 1;
const SCAN_QUEUE_MIN_DAYS = MERJAX_SUPERSEDE_LOOKBACK_DAYS + SCAN_QUEUE_MARGIN_DAYS; // 8 (GT-4.1)
const IDENTIFIER_RE = /^[a-z][a-z0-9_]{0,62}$/;

const deepFreeze = (obj) => {
  for (const val of Object.values(obj)) if (val && typeof val === 'object') Object.freeze(val);
  return Object.freeze(obj);
};

// Every table, idColumn, and timestampColumn maps directly to website/migrations/schema/0001_baseline.sql.
const RETENTION_POLICY = deepFreeze({
  scan_results_hot: { table: 'scans', idColumn: 'id', timestampColumn: 'completed_at', days: 90, minDays: 7 },
  scan_queue_finished: { table: 'scan_queue', idColumn: 'id', timestampColumn: 'completed_at', days: 14, minDays: SCAN_QUEUE_MIN_DAYS },
  usage_events_raw: { table: 'usage_events', idColumn: 'id', timestampColumn: 'occurred_at', days: 90, minDays: 30 },
  api_calls_raw: { table: 'api_calls', idColumn: 'id', timestampColumn: 'created_at', days: 90, minDays: 30 },
  scan_findings_raw: { table: 'scan_findings', idColumn: 'id', timestampColumn: 'ts', days: 90, minDays: 30 },
  heal_history_records: { table: 'heal_history', idColumn: 'id', timestampColumn: 'triggered_at', days: 90, minDays: 30 },
  support_messages_archived: { table: 'support_messages', idColumn: 'id', timestampColumn: 'created_at', days: 90, minDays: 30 },
  auth_tokens_expired: { table: 'auth_tokens', idColumn: 'id', timestampColumn: 'expires_at', days: 7, minDays: 1 },
  admin_sessions_expired: { table: 'admin_sessions', idColumn: 'jti', timestampColumn: 'expires_at', days: 7, minDays: 1 },
  audit_logs: { table: 'audit_log', idColumn: 'id', timestampColumn: 'created_at', days: AUDIT_LOG_MIN_DAYS, minDays: AUDIT_LOG_MIN_DAYS },
});

// Load-time guard: a scan_queue window below the Merjax lookback + margin would delete event_id rows that
// supersede still needs. Throwing here fails the worker tick and the purge CLI loudly (never a silent short window).
for (const [dataClass, rule] of Object.entries(RETENTION_POLICY)) {
  if (rule.table === 'scan_queue' && (rule.days < SCAN_QUEUE_MIN_DAYS || rule.minDays < SCAN_QUEUE_MIN_DAYS)) {
    throw new Error(`retention-policy: ${dataClass} window ${rule.days}d/${rule.minDays}d is under the ${SCAN_QUEUE_MIN_DAYS}d scan_queue floor`);
  }
}

const isValidIdentifier = (v) => typeof v === 'string' && IDENTIFIER_RE.test(v);
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

const formatSql = (table, idColumn, timestampColumn) => ({
  countSql: `SELECT COUNT(*)::int AS eligible FROM ${table} WHERE ${timestampColumn} < $1`,
  deleteSql: `DELETE FROM ${table} WHERE ${idColumn} IN (`
    + `SELECT ${idColumn} FROM ${table} WHERE ${timestampColumn} < $1 `
    + `ORDER BY ${timestampColumn} ASC LIMIT $2 FOR UPDATE SKIP LOCKED) RETURNING 1`,
});

function parseNow(now) {
  if (now === undefined) return new Date();
  if (now === null || typeof now === 'boolean') return null;
  if (now instanceof Date) return Number.isFinite(now.getTime()) ? new Date(now.getTime()) : null;
  if (typeof now === 'number') {
    const d = Number.isFinite(now) ? new Date(now) : null;
    return d && Number.isFinite(d.getTime()) ? d : null;
  }
  if (typeof now === 'string' && now.trim().length > 0) {
    const d = new Date(now);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  return null;
}

function parseStrictIsoMs(iso) {
  if (typeof iso !== 'string' || iso.length < 20 || iso.length > 32) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) && d.toISOString() === iso ? ms : null;
}

function resolveBaselineFloor(dataClass, table) {
  let floor = hasOwn(RETENTION_POLICY, dataClass) ? RETENTION_POLICY[dataClass].minDays : 1;
  for (const rule of Object.values(RETENTION_POLICY)) {
    if (rule.table === table && rule.minDays > floor) floor = rule.minDays;
  }
  return floor;
}

function resolveTargetClasses(policy, tables) {
  const allKeys = Object.keys(policy).sort();
  if (tables === undefined) return { ok: true, classes: allKeys };
  if (!Array.isArray(tables) || tables.length === 0) return { ok: false, status: 'NOT CHECKED', reason: 'invalid-tables-filter' };
  const picked = new Set();
  const blocked = [];
  const notChecked = [];
  for (const raw of tables) {
    if (!isValidIdentifier(raw)) { blocked.push(`invalid-table-identifier:${String(raw)}`); continue; }
    const exact = hasOwn(policy, raw);
    const byTable = allKeys.filter((k) => policy[k] && policy[k].table === raw);
    if (!exact && byTable.length === 0) { notChecked.push(`unknown-table:${raw}`); continue; }
    if (exact) picked.add(raw);
    if (!exact || (policy[raw] && policy[raw].table === raw)) {
      for (const k of byTable) picked.add(k);
    }
  }
  if (blocked.length > 0) return { ok: false, status: 'BLOCKED', reason: blocked[0], violations: blocked };
  if (notChecked.length > 0) return { ok: false, status: 'NOT CHECKED', reason: notChecked[0] };
  return { ok: true, classes: [...picked].sort() };
}

function buildStatement(dataClass, entry, nowMs, maxRowsPerTable) {
  if (!isValidIdentifier(dataClass)) return { status: 'BLOCKED', violation: `${String(dataClass)}: unsafe dataClass identifier` };
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { status: 'NOT CHECKED', reason: `unreadable-policy-entry:${dataClass}` };
  }
  const table = entry.table;
  const idColumn = entry.idColumn === undefined ? 'id' : entry.idColumn;
  const timestampColumn = entry.timestampColumn;
  if (!isValidIdentifier(table) || !isValidIdentifier(idColumn) || !isValidIdentifier(timestampColumn)) {
    return { status: 'BLOCKED', violation: `${dataClass}: unsafe SQL identifier` };
  }
  if (!Number.isInteger(entry.days)) return { status: 'NOT CHECKED', reason: `invalid-retention-days:${dataClass}` };
  if (entry.minDays !== undefined && (!Number.isInteger(entry.minDays) || entry.minDays < 1 || entry.minDays > MAX_RETENTION_DAYS)) {
    return { status: 'NOT CHECKED', reason: `invalid-min-days:${dataClass}` };
  }
  const minDays = Math.max(resolveBaselineFloor(dataClass, table), entry.minDays || 1);
  if (entry.days < minDays) {
    return { status: 'BLOCKED', violation: `${dataClass}: retention ${entry.days}d violates minimum floor ${minDays}d` };
  }
  if (entry.days > MAX_RETENTION_DAYS) return { status: 'NOT CHECKED', reason: `retention-days-out-of-range:${dataClass}` };
  const cutoffMs = nowMs - entry.days * DAY_MS;
  const cutoffDate = new Date(cutoffMs);
  if (!Number.isFinite(cutoffMs) || !Number.isFinite(cutoffDate.getTime())) {
    return { status: 'NOT CHECKED', reason: `cutoff-timestamp-overflow:${dataClass}` };
  }
  const cutoffIso = cutoffDate.toISOString();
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
      status: 'BLOCKED', reason: `maxRowsPerTable must be an integer between ${MAX_ROWS_MIN} and ${MAX_ROWS_MAX}`,
      statements: [], violations: [`maxRowsPerTable out of bounds (${String(maxRowsPerTable)})`],
    };
  }
  const targets = resolveTargetClasses(policy, tables);
  if (!targets.ok) {
    return {
      status: targets.status, reason: targets.reason, statements: [],
      violations: targets.status === 'BLOCKED' ? (targets.violations || [targets.reason]) : [],
    };
  }
  const statements = [];
  const violations = [];
  const notChecked = [];
  for (const dataClass of targets.classes) {
    const built = buildStatement(dataClass, policy[dataClass], nowDate.getTime(), maxRowsPerTable);
    if (built.status === 'BLOCKED') violations.push(built.violation);
    else if (built.status === 'NOT CHECKED') notChecked.push(built.reason);
    else statements.push(built.statement);
  }
  if (violations.length > 0) return { status: 'BLOCKED', reason: 'retention-floor-violation', statements: [], violations };
  if (notChecked.length > 0) return { status: 'NOT CHECKED', reason: notChecked[0], statements: [], violations: [] };
  return { status: 'PASSED', nowIso: nowDate.toISOString(), maxRowsPerTable, statements, violations: [] };
}

const runQuery = (sql, text, params) => (typeof sql.query === 'function' ? sql.query(text, params) : sql(text, params));

function parseNonNegInt(raw) {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return null;
  const num = Number(raw);
  return Number.isInteger(num) && num >= 0 ? num : null;
}

function extractCount(res, isDryRun, hasReturning = false) {
  if (typeof res === 'number') return parseNonNegInt(res);
  if (!res || typeof res !== 'object') return null;
  if (!isDryRun && !Array.isArray(res) && hasOwn(res, 'rowCount')) return parseNonNegInt(res.rowCount);
  const rows = Array.isArray(res) ? res : (Array.isArray(res.rows) ? res.rows : null);
  if (!rows) return null;
  if (rows.length > 0 && rows[0] && typeof rows[0] === 'object' && !Array.isArray(rows[0])) {
    const raw = isDryRun ? (rows[0].eligible ?? rows[0].count) : (rows[0].deleted ?? rows[0].count);
    if (raw !== undefined) return parseNonNegInt(raw);
  }
  if (!isDryRun && hasReturning && rows.every((r) => r && typeof r === 'object' && !Array.isArray(r))) {
    return rows.length;
  }
  return null;
}

function isValidStatement(stmt, planNowMs, currentNowMs, planMaxRows) {
  if (!stmt || typeof stmt !== 'object' || Array.isArray(stmt)) return false;
  if (!isValidIdentifier(stmt.dataClass) || !isValidIdentifier(stmt.table)
    || !isValidIdentifier(stmt.idColumn) || !isValidIdentifier(stmt.timestampColumn)) return false;
  const expected = formatSql(stmt.table, stmt.idColumn, stmt.timestampColumn);
  if (stmt.countSql !== expected.countSql || stmt.deleteSql !== expected.deleteSql) return false;
  if (!Number.isInteger(stmt.maxRows) || stmt.maxRows < MAX_ROWS_MIN || stmt.maxRows > MAX_ROWS_MAX) return false;
  if (planMaxRows !== undefined && stmt.maxRows > planMaxRows) return false;
  if (!Array.isArray(stmt.countParams) || stmt.countParams.length !== 1) return false;
  if (!Array.isArray(stmt.params) || stmt.params.length !== 2) return false;
  const cutoffMs = parseStrictIsoMs(stmt.cutoffIso);
  if (cutoffMs === null || stmt.countParams[0] !== stmt.cutoffIso || stmt.params[0] !== stmt.cutoffIso) return false;
  if (stmt.params[1] !== stmt.maxRows) return false;
  const baselineFloor = resolveBaselineFloor(stmt.dataClass, stmt.table);
  if (!Number.isInteger(stmt.minDays) || stmt.minDays < baselineFloor || stmt.minDays > MAX_RETENTION_DAYS) return false;
  if (!Number.isInteger(stmt.days) || stmt.days < stmt.minDays || stmt.days > MAX_RETENTION_DAYS) return false;
  if (cutoffMs !== planNowMs - stmt.days * DAY_MS) return false;
  return cutoffMs <= Math.min(planNowMs, currentNowMs) - stmt.minDays * DAY_MS;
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
    const count = extractCount(res, dryRun, !dryRun && stmt.deleteSql.endsWith(' RETURNING 1'));
    if (count === null) {
      return { ...base, status: 'NOT CHECKED', deletedRows: 0, wouldDeleteRows: 0, error: 'unreadable-query-result' };
    }
    return {
      ...base, status: 'PASSED', deletedRows: dryRun ? 0 : count,
      wouldDeleteRows: count, cappedWouldDeleteRows: Math.min(count, stmt.maxRows),
    };
  } catch (err) {
    return { ...base, status: 'NOT CHECKED', deletedRows: 0, wouldDeleteRows: 0, error: err?.message || String(err) };
  }
}

async function executeRetentionPurge(opts = {}) {
  const dryRun = opts && opts.dryRun !== undefined ? opts.dryRun : true;
  if (typeof dryRun !== 'boolean') return emptyReceipt('NOT CHECKED', true, 'invalid-dry-run-flag');
  const { sql, plan, now } = opts || {};
  const currentNowDate = parseNow(now);
  if (!currentNowDate) return emptyReceipt('NOT CHECKED', dryRun, 'invalid-now-timestamp');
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
  const currentNowMs = currentNowDate.getTime();
  const planNowMs = parseStrictIsoMs(plan.nowIso);
  if (planNowMs === null || planNowMs > currentNowMs + MAX_FUTURE_SKEW_MS) {
    return emptyReceipt('BLOCKED', dryRun, 'invalid-plan-timestamp');
  }
  const planMaxRows = plan.maxRowsPerTable;
  if (planMaxRows !== undefined && (!Number.isInteger(planMaxRows) || planMaxRows < MAX_ROWS_MIN || planMaxRows > MAX_ROWS_MAX)) {
    return emptyReceipt('BLOCKED', dryRun, 'invalid-plan-statement');
  }
  if (!plan.statements.every((stmt) => isValidStatement(stmt, planNowMs, currentNowMs, planMaxRows))) {
    return emptyReceipt('BLOCKED', dryRun, 'invalid-plan-statement');
  }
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
    status: hasError ? 'NOT CHECKED' : 'PASSED', ...(hasError ? { reason: 'sql-execution-failed' } : {}),
    dryRun, results, totalDeleted, totalWouldDelete,
  };
}

module.exports = {
  RETENTION_POLICY, MAX_ROWS_MIN, MAX_ROWS_MAX, DEFAULT_MAX_ROWS, MAX_RETENTION_DAYS,
  AUDIT_LOG_MIN_DAYS, SCAN_QUEUE_MIN_DAYS, MERJAX_SUPERSEDE_LOOKBACK_DAYS, planRetentionPurge, executeRetentionPurge,
};
