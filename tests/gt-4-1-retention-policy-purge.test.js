'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('assert/strict');
const { DEFAULT_RETENTION_YEARS } = require('../website/app/lib/audit-log-store');
const {
  RETENTION_POLICY, AUDIT_LOG_MIN_DAYS, SCAN_QUEUE_MIN_DAYS,
  planRetentionPurge, executeRetentionPurge,
} = require('../website/app/lib/retention-policy');

const FIXED_NOW = '2026-01-15T00:00:00.000Z';

function makeRecorderSql(responder) {
  const calls = [];
  return {
    calls,
    async query(text, params) {
      calls.push({ text, params });
      return responder(text, params, calls);
    },
  };
}

function parseBaselineSchema() {
  const sqlText = fs.readFileSync(path.join(__dirname, '..', 'website', 'migrations', 'schema', '0001_baseline.sql'), 'utf8');
  const tables = new Map();
  for (const block of sqlText.split('--#')) {
    const head = /CREATE TABLE IF NOT EXISTS ([a-z0-9_]+)\s*\(([\s\S]*)\)/i.exec(block);
    if (!head) continue;
    const cols = new Set();
    for (const rawLine of head[2].split('\n')) {
      const line = rawLine.trim();
      if (!line || /^(PRIMARY|UNIQUE|CHECK|FOREIGN|CONSTRAINT)\b/i.test(line)) continue;
      const col = /^([a-z][a-z0-9_]*)\s+/i.exec(line);
      if (col) cols.add(col[1]);
    }
    tables.set(head[1], cols);
  }
  return tables;
}

describe('RETENTION_POLICY schema contract & single source of truth', () => {
  it('maps every policy entry to real baseline schema tables/columns and aligns floors', () => {
    const schema = parseBaselineSchema();
    const expectedTables = [
      'scans', 'scan_queue', 'usage_events', 'api_calls', 'scan_findings',
      'heal_history', 'support_messages', 'auth_tokens', 'admin_sessions', 'audit_log',
    ];
    assert.deepEqual(Object.values(RETENTION_POLICY).map((r) => r.table).sort(), expectedTables.sort());
    assert.equal(Object.prototype.hasOwnProperty.call(RETENTION_POLICY, 'webhook_deliveries'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(RETENTION_POLICY, 'telemetry_jsonl'), false);
    assert.equal(Object.isFrozen(RETENTION_POLICY), true);
    for (const [cls, rule] of Object.entries(RETENTION_POLICY)) {
      assert.equal(Object.isFrozen(rule), true, `${cls} frozen`);
      const cols = schema.get(rule.table);
      assert.ok(cols, `${cls}: missing table ${rule.table}`);
      assert.ok(cols.has(rule.idColumn), `${cls}: missing idColumn ${rule.idColumn}`);
      assert.ok(cols.has(rule.timestampColumn), `${cls}: missing timestampColumn ${rule.timestampColumn}`);
      assert.ok(rule.minDays >= 1 && rule.minDays <= rule.days, cls);
    }
    assert.equal(AUDIT_LOG_MIN_DAYS, DEFAULT_RETENTION_YEARS * 365);
    assert.equal(RETENTION_POLICY.audit_logs.minDays, 2555);
    assert.equal(RETENTION_POLICY.audit_logs.days, 2555);
    assert.equal(SCAN_QUEUE_MIN_DAYS, 8);
    assert.equal(RETENTION_POLICY.scan_queue_finished.minDays, 8);
    assert.throws(() => { RETENTION_POLICY.audit_logs.days = 1; }, TypeError);
  });
});

describe('planRetentionPurge control pairs', () => {
  it('quiet control: default policy produces deterministic parameterized RETURNING 1 SQL', () => {
    const plan = planRetentionPurge({ now: FIXED_NOW, maxRowsPerTable: 500 });
    assert.equal(plan.status, 'PASSED');
    assert.equal(plan.nowIso, FIXED_NOW);
    assert.equal(plan.statements.length, 10);
    assert.deepEqual(plan.violations, []);
    const byClass = Object.fromEntries(plan.statements.map((s) => [s.dataClass, s]));
    assert.equal(byClass.scan_results_hot.cutoffIso, '2025-10-17T00:00:00.000Z');
    assert.equal(byClass.scan_queue_finished.cutoffIso, '2026-01-01T00:00:00.000Z');
    assert.equal(byClass.audit_logs.cutoffIso, '2019-01-17T00:00:00.000Z');
    assert.equal(
      byClass.scan_results_hot.deleteSql,
      'DELETE FROM scans WHERE id IN (SELECT id FROM scans WHERE completed_at < $1 ORDER BY completed_at ASC LIMIT $2 FOR UPDATE SKIP LOCKED) RETURNING 1',
    );
    assert.deepEqual(byClass.scan_results_hot.params, ['2025-10-17T00:00:00.000Z', 500]);
    assert.deepEqual(byClass.scan_results_hot.countParams, ['2025-10-17T00:00:00.000Z']);
  });

  it('selects ALL matching classes when filtering by a shared physical table name', () => {
    const multiPolicy = {
      scans_a: { table: 'scans', idColumn: 'id', timestampColumn: 'completed_at', days: 30, minDays: 7 },
      scans_b: { table: 'scans', idColumn: 'id', timestampColumn: 'created_at', days: 90, minDays: 7 },
      other: { table: 'api_calls', idColumn: 'id', timestampColumn: 'created_at', days: 90, minDays: 30 },
    };
    const plan = planRetentionPurge({ now: FIXED_NOW, policy: multiPolicy, tables: ['scans'] });
    assert.equal(plan.status, 'PASSED');
    assert.deepEqual(plan.statements.map((s) => s.dataClass), ['scans_a', 'scans_b']);
  });

  it('blocks floor violations (7y audit_log, 8d scan_queue, alias) and prioritizes BLOCKED over NOT CHECKED', () => {
    const loweredAudit = planRetentionPurge({ now: FIXED_NOW, policy: { ...RETENTION_POLICY, audit_logs: { ...RETENTION_POLICY.audit_logs, days: 365 } } });
    assert.equal(loweredAudit.status, 'BLOCKED');
    assert.ok(loweredAudit.violations[0].includes('audit_logs') && loweredAudit.violations[0].includes('2555d'));
    const loweredQueue = planRetentionPurge({ now: FIXED_NOW, policy: { ...RETENTION_POLICY, scan_queue_finished: { ...RETENTION_POLICY.scan_queue_finished, days: 7 } } });
    assert.equal(loweredQueue.status, 'BLOCKED');
    assert.ok(loweredQueue.violations[0].includes('8d'));
    const forgedFloor = planRetentionPurge({ now: FIXED_NOW, policy: { alias_audit: { table: 'audit_log', timestampColumn: 'created_at', days: 365, minDays: 1 } } });
    assert.equal(forgedFloor.status, 'BLOCKED');
    assert.ok(forgedFloor.violations[0].includes('2555d'));
    const mixed = planRetentionPurge({
      now: FIXED_NOW,
      policy: {
        a_broken: { table: 'scans', timestampColumn: 'completed_at', days: 'bad' },
        z_audit: { table: 'audit_log', timestampColumn: 'created_at', days: 10 },
      },
    });
    assert.equal(mixed.status, 'BLOCKED');
    assert.ok(mixed.violations[0].includes('z_audit'));
    assert.equal(planRetentionPurge({ now: FIXED_NOW, tables: ['missing_table', 'scans; DROP TABLE x'] }).status, 'BLOCKED');
    assert.equal(planRetentionPurge({ now: FIXED_NOW, policy: { ...RETENTION_POLICY, audit_logs: { ...RETENTION_POLICY.audit_logs, days: 3000 } } }).status, 'PASSED');
  });

  it('guards against RangeError on huge days or extreme timestamps and validates bounds/identifiers', () => {
    const huge = planRetentionPurge({ now: FIXED_NOW, policy: { scan_results_hot: { ...RETENTION_POLICY.scan_results_hot, days: 200_000_000 } } });
    assert.equal(huge.status, 'NOT CHECKED');
    assert.equal(huge.statements.length, 0);
    assert.equal(planRetentionPurge({ now: 9e15 }).status, 'NOT CHECKED');
    assert.equal(planRetentionPurge({ now: -8.63999e15, tables: ['audit_logs'] }).status, 'NOT CHECKED');
    for (const bad of [0, -5, 10001, 1.5, '100', NaN]) {
      assert.equal(planRetentionPurge({ now: FIXED_NOW, maxRowsPerTable: bad }).status, 'BLOCKED', String(bad));
    }
    for (const badNow of [null, '', 'not-a-date', NaN, Infinity, false, new Date('bad')]) {
      assert.equal(planRetentionPurge({ now: badNow }).status, 'NOT CHECKED', String(badNow));
    }
    for (const badPolicy of [null, {}, [], 'invalid']) {
      assert.equal(planRetentionPurge({ now: FIXED_NOW, policy: badPolicy }).status, 'NOT CHECKED');
    }
    assert.equal(planRetentionPurge({ now: FIXED_NOW, tables: ['missing_table'] }).status, 'NOT CHECKED');
    assert.equal(planRetentionPurge({ now: FIXED_NOW, tables: [] }).status, 'NOT CHECKED');
  });
});

describe('executeRetentionPurge tamper guards, live RETURNING 1, and fail-closed honesty', () => {
  it('dryRun=true counts eligible rows and dryRun=false handles pg and Neon RETURNING 1', async () => {
    const plan = planRetentionPurge({ now: FIXED_NOW, maxRowsPerTable: 100, tables: ['scan_results_hot', 'audit_logs'] });
    const drySql = makeRecorderSql((text) => ({ rows: [{ eligible: text.includes('audit_log') ? 250 : 12 }] }));
    const dryRes = await executeRetentionPurge({ sql: drySql, plan });
    assert.equal(dryRes.status, 'PASSED');
    assert.equal(dryRes.totalDeleted, 0);
    assert.equal(dryRes.totalWouldDelete, 262);
    assert.equal(dryRes.results[0].cappedWouldDeleteRows, 100);
    assert.ok(drySql.calls.every((c) => c.text.startsWith('SELECT COUNT(*)') && !c.text.includes('DELETE')));

    const pgSql = makeRecorderSql((text) => ({ rowCount: text.includes('audit_log') ? 35 : 8 }));
    const pgRes = await executeRetentionPurge({ sql: pgSql, plan, dryRun: false });
    assert.equal(pgRes.status, 'PASSED');
    assert.equal(pgRes.totalDeleted, 43);
    assert.ok(pgSql.calls.every((c) => c.text.endsWith(' RETURNING 1') && c.params[1] === 100));

    const neonSql = async (text) => (text.includes('audit_log') ? [{ '?column?': 1 }, { '?column?': 1 }] : []);
    const neonRes = await executeRetentionPurge({ sql: neonSql, plan, dryRun: false });
    assert.equal(neonRes.status, 'PASSED');
    assert.equal(neonRes.totalDeleted, 2);
    assert.equal(neonRes.results.find((r) => r.table === 'scans').deletedRows, 0);
  });

  it('blocks every tampered plan variant (LIMIT NULL, floor wipe, future nowIso, bad dataClass/SQL)', async () => {
    const plan = planRetentionPurge({ now: FIXED_NOW, maxRowsPerTable: 50, tables: ['audit_logs'] });
    const s = plan.statements[0];
    const spy = makeRecorderSql(() => ({ rowCount: 99 }));
    const tamperedCases = [
      { ...plan, statements: [{ ...s, params: ['2099-12-31T00:00:00.000Z', null] }] },
      { ...plan, statements: [{ ...s, params: [s.cutoffIso, 999999] }] },
      { ...plan, statements: [{ ...s, countParams: ['2099-12-31T00:00:00.000Z'] }] },
      { ...plan, statements: [{ ...s, days: 1, minDays: 1, cutoffIso: '2026-01-14T00:00:00.000Z', params: ['2026-01-14T00:00:00.000Z', 50], countParams: ['2026-01-14T00:00:00.000Z'] }] },
      { ...plan, nowIso: '2099-12-31T00:00:00.000Z', statements: [{ ...s, cutoffIso: '2093-01-01T00:00:00.000Z', params: ['2093-01-01T00:00:00.000Z', 50], countParams: ['2093-01-01T00:00:00.000Z'] }] },
      { ...plan, nowIso: 'not-a-date' },
      { ...plan, statements: [{ ...s, dataClass: '' }] },
      { ...plan, statements: [{ ...s, deleteSql: s.deleteSql.replace(' RETURNING 1', '') }] },
    ];
    for (const bad of tamperedCases) {
      assert.equal((await executeRetentionPurge({ sql: spy, plan: bad, dryRun: false })).status, 'BLOCKED');
    }
    assert.equal(spy.calls.length, 0);
  });

  it('returns NOT CHECKED on malformed DB results, missing sql, non-boolean dryRun, or thrown DB errors', async () => {
    const plan = planRetentionPurge({ now: FIXED_NOW, tables: ['scan_results_hot', 'usage_events_raw'] });
    assert.equal((await executeRetentionPurge({ sql: null, plan })).status, 'NOT CHECKED');
    assert.equal((await executeRetentionPurge({ sql: makeRecorderSql(() => ({})), plan, dryRun: 'false' })).status, 'NOT CHECKED');
    for (const weird of [{}, { rowCount: null, rows: [] }, null, [{ deleted: 'bad' }], ['bad']]) {
      const r = await executeRetentionPurge({ sql: makeRecorderSql(() => weird), plan, dryRun: false });
      assert.equal(r.status, 'NOT CHECKED', JSON.stringify(weird));
    }
    assert.equal((await executeRetentionPurge({ sql: makeRecorderSql(() => ({ rows: [] })), plan, dryRun: true })).status, 'NOT CHECKED');
    const flakySql = makeRecorderSql((text) => {
      if (text.includes('usage_events')) throw new Error('connection reset');
      return { rowCount: 7 };
    });
    const partial = await executeRetentionPurge({ sql: flakySql, plan, dryRun: false });
    assert.equal(partial.status, 'NOT CHECKED');
    assert.equal(partial.totalDeleted, 7);
    assert.ok(partial.results.find((r) => r.table === 'usage_events').error.includes('connection reset'));
  });
});
