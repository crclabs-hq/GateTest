'use strict';

const { describe, it } = require('node:test');
const assert = require('assert/strict');

const {
  RETENTION_POLICY,
  planRetentionPurge,
  executeRetentionPurge,
} = require('../website/app/lib/retention-policy');

const FIXED_NOW = '2026-12-04T00:00:00.000Z';

function makeRecorderSql(responder) {
  const calls = [];
  const sql = {
    calls,
    async query(text, params) {
      calls.push({ text, params });
      return responder(text, params, calls);
    },
  };
  return sql;
}

describe('RETENTION_POLICY single source of truth', () => {
  it('defines all 7 required classes with exact retention windows and deep freeze', () => {
    const expectedDays = {
      scan_results_hot: 30,
      scan_queue_finished: 14,
      usage_events_raw: 90,
      admin_sessions_expired: 7,
      audit_logs: 365,
      webhook_deliveries: 30,
      telemetry_jsonl: 30,
    };
    assert.deepEqual(Object.keys(RETENTION_POLICY).sort(), Object.keys(expectedDays).sort());
    assert.equal(Object.isFrozen(RETENTION_POLICY), true);
    for (const [k, days] of Object.entries(expectedDays)) {
      assert.equal(RETENTION_POLICY[k].days, days, k);
      assert.equal(Object.isFrozen(RETENTION_POLICY[k]), true, `${k} frozen`);
      assert.ok(RETENTION_POLICY[k].minDays >= 1 && RETENTION_POLICY[k].minDays <= days, k);
    }
    assert.equal(RETENTION_POLICY.audit_logs.minDays, 365);
    assert.throws(() => { RETENTION_POLICY.audit_logs.days = 1; }, TypeError);
  });
});

describe('planRetentionPurge control pairs', () => {
  it('quiet control: default policy produces deterministic, parameterized, lock-safe SQL', () => {
    const plan = planRetentionPurge({ now: FIXED_NOW, maxRowsPerTable: 500 });
    assert.equal(plan.status, 'PASSED');
    assert.equal(plan.nowIso, FIXED_NOW);
    assert.equal(plan.maxRowsPerTable, 500);
    assert.equal(plan.statements.length, 7);
    assert.deepEqual(plan.violations, []);

    const byClass = Object.fromEntries(plan.statements.map((s) => [s.dataClass, s]));
    assert.equal(byClass.scan_results_hot.cutoffIso, '2026-11-04T00:00:00.000Z');
    assert.equal(byClass.audit_logs.cutoffIso, '2025-12-04T00:00:00.000Z');
    assert.equal(byClass.admin_sessions_expired.cutoffIso, '2026-11-27T00:00:00.000Z');
    assert.equal(
      byClass.scan_results_hot.deleteSql,
      'DELETE FROM scans WHERE id IN (SELECT id FROM scans WHERE completed_at < $1 ORDER BY completed_at ASC LIMIT $2 FOR UPDATE SKIP LOCKED)',
    );
    assert.deepEqual(byClass.scan_results_hot.params, ['2026-11-04T00:00:00.000Z', 500]);
    assert.deepEqual(byClass.scan_results_hot.countParams, ['2026-11-04T00:00:00.000Z']);
  });

  it('filters deterministically by data class or physical table name', () => {
    const plan = planRetentionPurge({ now: FIXED_NOW, tables: ['audit_logs', 'scans', 'scan_results_hot'] });
    assert.equal(plan.status, 'PASSED');
    assert.deepEqual(plan.statements.map((s) => s.dataClass), ['audit_logs', 'scan_results_hot']);
  });

  it('blocks compliance floor violations (including minDays override & table alias bypass) and allows >= floor', () => {
    const lowered = planRetentionPurge({
      now: FIXED_NOW,
      policy: { ...RETENTION_POLICY, audit_logs: { ...RETENTION_POLICY.audit_logs, days: 364 } },
    });
    assert.equal(lowered.status, 'BLOCKED');
    assert.equal(lowered.statements.length, 0);
    assert.match(lowered.violations[0], /audit_logs.*364d.*365d/);

    const forgedFloor = planRetentionPurge({
      now: FIXED_NOW,
      policy: { alias_audit: { table: 'audit_log', timestampColumn: 'created_at', days: 30, minDays: 1 } },
    });
    assert.equal(forgedFloor.status, 'BLOCKED');
    assert.match(forgedFloor.violations[0], /365d/);

    const extended = planRetentionPurge({
      now: FIXED_NOW,
      policy: { ...RETENTION_POLICY, audit_logs: { ...RETENTION_POLICY.audit_logs, days: 730 } },
    });
    assert.equal(extended.status, 'PASSED');
  });

  it('validates maxRowsPerTable bounds and SQL identifiers strictly', () => {
    for (const bad of [0, -5, 10001, 1.5, '100', NaN]) {
      assert.equal(planRetentionPurge({ now: FIXED_NOW, maxRowsPerTable: bad }).status, 'BLOCKED', String(bad));
    }
    assert.equal(planRetentionPurge({ now: FIXED_NOW, maxRowsPerTable: 1 }).status, 'PASSED');
    assert.equal(planRetentionPurge({ now: FIXED_NOW, maxRowsPerTable: 10000 }).status, 'PASSED');

    const badIdent = planRetentionPurge({ now: FIXED_NOW, tables: ['scans; DROP TABLE users'] });
    assert.equal(badIdent.status, 'BLOCKED');
    const badCol = planRetentionPurge({
      now: FIXED_NOW,
      policy: { x: { table: 'scans', timestampColumn: 'created_at; --', days: 30 } },
    });
    assert.equal(badCol.status, 'BLOCKED');
  });

  it('fails closed as NOT CHECKED on invalid now, unreadable policy, or unknown table', () => {
    for (const badNow of [null, '', 'not-a-date', NaN, Infinity, false, new Date('bad')]) {
      const res = planRetentionPurge({ now: badNow });
      assert.equal(res.status, 'NOT CHECKED', String(badNow));
      assert.equal(res.statements.length, 0);
    }
    for (const badPolicy of [null, {}, [], 'invalid']) {
      assert.equal(planRetentionPurge({ now: FIXED_NOW, policy: badPolicy }).status, 'NOT CHECKED');
    }
    assert.equal(planRetentionPurge({ now: FIXED_NOW, tables: ['missing_table'] }).status, 'NOT CHECKED');
    assert.equal(planRetentionPurge({ now: FIXED_NOW, tables: [] }).status, 'NOT CHECKED');
  });
});

describe('executeRetentionPurge dry-run, live execution, and fail-closed honesty', () => {
  it('dryRun=true (default) counts eligible rows without mutating any table', async () => {
    const plan = planRetentionPurge({ now: FIXED_NOW, maxRowsPerTable: 100, tables: ['scan_results_hot', 'audit_logs'] });
    const sql = makeRecorderSql((text) => ({ rows: [{ eligible: text.includes('audit_log') ? 250 : 12 }] }));

    const receipt = await executeRetentionPurge({ sql, plan });
    assert.equal(receipt.status, 'PASSED');
    assert.equal(receipt.dryRun, true);
    assert.equal(receipt.totalDeleted, 0);
    assert.equal(receipt.totalWouldDelete, 262);
    assert.equal(sql.calls.length, 2);
    assert.ok(sql.calls.every((c) => c.text.startsWith('SELECT COUNT(*)') && !c.text.includes('DELETE')));
    assert.equal(receipt.results[0].deletedRows, 0);
    assert.equal(receipt.results[0].wouldDeleteRows, 250);
    assert.equal(receipt.results[0].cappedWouldDeleteRows, 100);
  });

  it('dryRun=false executes bounded DELETE statements via both .query and callable sql clients', async () => {
    const plan = planRetentionPurge({ now: FIXED_NOW, maxRowsPerTable: 50, tables: ['scan_queue_finished', 'admin_sessions_expired'] });
    const sql = makeRecorderSql((text) => ({ rowCount: text.includes('scan_queue') ? 35 : 8 }));

    const receipt = await executeRetentionPurge({ sql, plan, dryRun: false });
    assert.equal(receipt.status, 'PASSED');
    assert.equal(receipt.dryRun, false);
    assert.equal(receipt.totalDeleted, 43);
    assert.ok(sql.calls.every((c) => c.text.startsWith('DELETE FROM ') && c.params[1] === 50));

    const fnCalls = [];
    const fnSql = async (text, params) => { fnCalls.push({ text, params }); return [{ deleted: 4 }]; };
    const fnReceipt = await executeRetentionPurge({ sql: fnSql, plan, dryRun: false });
    assert.equal(fnReceipt.status, 'PASSED');
    assert.equal(fnReceipt.totalDeleted, 8);
    assert.equal(fnCalls.length, 2);
  });

  it('fails closed on missing sql, blocked/tampered plans, non-boolean dryRun, or thrown DB errors', async () => {
    const okPlan = planRetentionPurge({ now: FIXED_NOW, tables: ['scan_results_hot', 'usage_events_raw'] });
    assert.equal((await executeRetentionPurge({ sql: null, plan: okPlan })).status, 'NOT CHECKED');
    assert.equal((await executeRetentionPurge({ sql: {}, plan: okPlan })).status, 'NOT CHECKED');
    assert.equal((await executeRetentionPurge({ sql: makeRecorderSql(() => ({})), plan: okPlan, dryRun: 'false' })).status, 'NOT CHECKED');

    const blockedPlan = planRetentionPurge({
      now: FIXED_NOW,
      policy: { ...RETENTION_POLICY, audit_logs: { ...RETENTION_POLICY.audit_logs, days: 10 } },
    });
    const spy = makeRecorderSql(() => ({ rowCount: 99 }));
    const blockedReceipt = await executeRetentionPurge({ sql: spy, plan: blockedPlan, dryRun: false });
    assert.equal(blockedReceipt.status, 'BLOCKED');
    assert.equal(spy.calls.length, 0);

    const tampered = { ...okPlan, statements: [{ ...okPlan.statements[0], deleteSql: 'DELETE FROM scans' }] };
    assert.equal((await executeRetentionPurge({ sql: spy, plan: tampered, dryRun: false })).status, 'BLOCKED');
    assert.equal(spy.calls.length, 0);

    const flakySql = makeRecorderSql((text) => {
      if (text.includes('usage_events')) throw new Error('connection reset');
      return { rowCount: 7 };
    });
    const partial = await executeRetentionPurge({ sql: flakySql, plan: okPlan, dryRun: false });
    assert.equal(partial.status, 'NOT CHECKED');
    assert.equal(partial.totalDeleted, 7);
    assert.equal(partial.results.find((r) => r.table === 'usage_events').status, 'NOT CHECKED');
    assert.match(partial.results.find((r) => r.table === 'usage_events').error, /connection reset/);
  });
});
