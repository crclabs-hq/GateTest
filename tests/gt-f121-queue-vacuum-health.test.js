'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  evaluateQueueVacuumHealth,
  buildQueueVacuumHardeningPlan,
  planHotRowArchivalBatch,
  isValidPgIdentifier,
} = require('../src/core/queue-vacuum-health');
const {
  MIN_ARCHIVE_AGE_HOURS,
  DEFAULT_ARCHIVE_BATCH_LIMIT,
  MAX_ARCHIVE_BATCH_LIMIT,
  archiveFinishedScanQueueRows,
} = require('../website/app/lib/scan-queue-health');

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;

describe('GT-F.121 evaluateQueueVacuumHealth', () => {
  it('quiet controls: healthy queue, low-volume dead tuples, and fresh empty table PASS', () => {
    const healthy = evaluateQueueVacuumHealth({
      liveTuples: 4000, deadTuples: 200, lastAutovacuumAt: NOW - HOUR_MS,
      oldestIdleInTxSec: 12, now: NOW,
    });
    assert.equal(healthy.status, 'PASSED');
    assert.equal(healthy.violations.length, 0);
    assert.equal(healthy.recommendations.length, 0);
    assert.ok(Math.abs(healthy.deadRatio - 200 / 4200) < 1e-9);

    const smallQueue = evaluateQueueVacuumHealth({
      liveTuples: 100, deadTuples: 999, lastAutovacuumAt: NOW - HOUR_MS, oldestIdleInTxSec: 299, now: NOW,
    });
    assert.equal(smallQueue.status, 'PASSED');
    const empty = evaluateQueueVacuumHealth({
      liveTuples: 0, deadTuples: 0, lastAutovacuumAt: null, oldestIdleInTxSec: 0, now: NOW,
    });
    assert.equal(empty.status, 'PASSED');
    assert.equal(empty.deadRatio, 0);
  });

  it('positive control: blocks dead-tuple ratio bloat at >= 20% when deadTuples >= 1000', () => {
    const res = evaluateQueueVacuumHealth({
      liveTuples: 4000, deadTuples: 1000, lastAutovacuumAt: NOW - HOUR_MS, oldestIdleInTxSec: 5, now: NOW,
    });
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.deadRatio, 0.2);
    assert.deepEqual(res.violations.map((v) => v.checkId), ['queue_dead_tuple_bloat']);
    assert.ok(res.recommendations.length >= 1);
  });

  it('positive control: blocks idle-in-transaction xmin horizon blocker at >= 300s', () => {
    const res = evaluateQueueVacuumHealth({
      liveTuples: 5000, deadTuples: 50, lastAutovacuumAt: NOW - HOUR_MS, oldestIdleInTxSec: 300, now: NOW,
    });
    assert.equal(res.status, 'BLOCKED');
    assert.deepEqual(res.violations.map((v) => v.checkId), ['queue_idle_in_tx_horizon']);
    assert.match(res.recommendations[0], /idle_in_transaction_session_timeout/);
  });

  it('positive control: blocks stale autovacuum (> 24h) when deadTuples > 0; exact 24h passes', () => {
    const atLimit = evaluateQueueVacuumHealth({
      liveTuples: 5000, deadTuples: 50, lastAutovacuumAt: new Date(NOW - 24 * HOUR_MS).toISOString(),
      oldestIdleInTxSec: 0, now: NOW,
    });
    assert.equal(atLimit.status, 'PASSED');

    const stale = evaluateQueueVacuumHealth({
      liveTuples: 5000, deadTuples: 50, lastAutovacuumAt: new Date(NOW - 24 * HOUR_MS - 1000),
      oldestIdleInTxSec: 0, now: NOW,
    });
    assert.equal(stale.status, 'BLOCKED');
    assert.deepEqual(stale.violations.map((v) => v.checkId), ['queue_stale_autovacuum']);
  });

  it('reports all compound violations and supports custom thresholds', () => {
    const compound = evaluateQueueVacuumHealth({
      liveTuples: 2000, deadTuples: 2000, lastAutovacuumAt: NOW - 48 * HOUR_MS,
      oldestIdleInTxSec: 600, now: NOW,
    });
    assert.equal(compound.status, 'BLOCKED');
    assert.deepEqual(
      compound.violations.map((v) => v.checkId),
      ['queue_dead_tuple_bloat', 'queue_idle_in_tx_horizon', 'queue_stale_autovacuum'],
    );

    const tightened = evaluateQueueVacuumHealth({
      liveTuples: 900, deadTuples: 100, lastAutovacuumAt: NOW - HOUR_MS,
      oldestIdleInTxSec: 5, now: NOW,
      thresholds: { maxDeadRatio: 0.1, minDeadTuplesForRatio: 50 },
    });
    assert.equal(tightened.status, 'BLOCKED');
  });

  it('three-state honesty: returns NOT CHECKED for null, non-finite, or unreadable metrics', () => {
    const cases = [
      null,
      { liveTuples: null, deadTuples: 10, lastAutovacuumAt: NOW, oldestIdleInTxSec: 0, now: NOW },
      { liveTuples: 10, deadTuples: Number.NaN, lastAutovacuumAt: NOW, oldestIdleInTxSec: 0, now: NOW },
      { liveTuples: 10, deadTuples: 10, lastAutovacuumAt: NOW, oldestIdleInTxSec: Infinity, now: NOW },
      { liveTuples: -1, deadTuples: 10, lastAutovacuumAt: NOW, oldestIdleInTxSec: 0, now: NOW },
      { liveTuples: 10, deadTuples: 10, lastAutovacuumAt: 'not-a-date', oldestIdleInTxSec: 0, now: NOW },
      { liveTuples: 10, deadTuples: 10, lastAutovacuumAt: null, oldestIdleInTxSec: 0, now: NOW },
      { liveTuples: 10, deadTuples: 10, lastAutovacuumAt: NOW, oldestIdleInTxSec: 0, now: 'invalid' },
      { liveTuples: 10, deadTuples: 10, lastAutovacuumAt: NOW, oldestIdleInTxSec: 0, now: NOW, thresholds: { maxDeadRatio: 0 } },
    ];
    for (const input of cases) {
      const res = evaluateQueueVacuumHealth(input);
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.violations.length, 0);
      assert.ok(res.recommendations.length >= 1);
    }
  });
});

describe('GT-F.121 buildQueueVacuumHardeningPlan', () => {
  it('emits structured declarative descriptors for partial index, autovacuum tuning, archive table, and idle timeout', () => {
    const plan = buildQueueVacuumHardeningPlan();
    assert.equal(plan.migrationHome, 'website/migrations/schema/');
    assert.deepEqual(plan.partialIndex, {
      operation: 'partial-index',
      indexName: 'idx_scan_queue_pending',
      table: 'scan_queue',
      columns: ['created_at', 'id'],
      predicate: "status = 'pending'",
      concurrently: true,
      ifNotExists: true,
    });
    assert.deepEqual(plan.autovacuumTuning, {
      operation: 'autovacuum-tuning',
      table: 'scan_queue',
      settings: {
        autovacuum_vacuum_scale_factor: 0.05,
        autovacuum_analyze_scale_factor: 0.02,
      },
    });
    assert.deepEqual(plan.archiveTableSpec, {
      operation: 'archive-table',
      archiveTable: 'scan_queue_archive',
      likeTable: 'scan_queue',
      including: ['DEFAULTS', 'CONSTRAINTS'],
      ifNotExists: true,
    });
    assert.deepEqual(plan.idleInTxTimeout, {
      operation: 'idle-in-tx-timeout',
      scope: 'session',
      roleName: null,
      setting: 'idle_in_transaction_session_timeout',
      timeoutMs: 60000,
    });
    assert.equal(plan.operations.length, 4);
    assert.deepEqual(
      plan.operations.map((op) => op.operation),
      ['partial-index', 'autovacuum-tuning', 'archive-table', 'idle-in-tx-timeout'],
    );

    const longName = `q_${'a'.repeat(60)}`;
    const withRole = buildQueueVacuumHardeningPlan({
      tableName: longName, archiveTable: 'q_archive', idleInTxTimeoutMs: 45000, roleName: 'app_web',
    });
    assert.ok(withRole.indexName.length <= 63);
    assert.deepEqual(withRole.idleInTxTimeout, {
      operation: 'idle-in-tx-timeout',
      scope: 'role',
      roleName: 'app_web',
      setting: 'idle_in_transaction_session_timeout',
      timeoutMs: 45000,
    });
  });

  it('rejects SQL injection attempts, identical archive table, and invalid timeout values', () => {
    const badNames = [
      'scan_queue; DROP TABLE users;--', "scan_queue' OR '1'='1", 'public.scan_queue',
      '123_queue', 'ScanQueue', 'scan-queue', '', 'a'.repeat(64),
    ];
    for (const name of badNames) {
      assert.equal(isValidPgIdentifier(name), false);
      assert.throws(() => buildQueueVacuumHardeningPlan({ tableName: name }), /Invalid PostgreSQL identifier/);
      assert.throws(() => buildQueueVacuumHardeningPlan({ archiveTable: name }), /Invalid PostgreSQL identifier/);
    }
    assert.throws(() => buildQueueVacuumHardeningPlan({ tableName: 'q', archiveTable: 'q' }), /must differ/);
    assert.throws(() => buildQueueVacuumHardeningPlan({ roleName: 'bad;role' }), /Invalid PostgreSQL identifier/);
    assert.throws(() => buildQueueVacuumHardeningPlan({ idleInTxTimeoutMs: 500 }), /idleInTxTimeoutMs/);
    assert.throws(() => buildQueueVacuumHardeningPlan({ idleInTxTimeoutMs: 4000000 }), /idleInTxTimeoutMs/);
    assert.throws(() => buildQueueVacuumHardeningPlan({ idleInTxTimeoutMs: Number.NaN }), /idleInTxTimeoutMs/);
  });
});

describe('GT-F.121 planHotRowArchivalBatch', () => {
  it('quiet control and bounded deterministic archival batch plan with SKIP LOCKED', () => {
    const empty = planHotRowArchivalBatch({ finishedCount: 0 });
    assert.equal(empty.status, 'PASSED');
    assert.equal(empty.totalBatches, 0);
    assert.equal(empty.requiresArchival, false);

    const plan = planHotRowArchivalBatch({ finishedCount: 1250, olderThanHours: 48, batchLimit: 500 });
    assert.equal(plan.status, 'PASSED');
    assert.equal(plan.totalBatches, 3);
    assert.equal(plan.firstBatchSize, 500);
    assert.equal(plan.lastBatchSize, 250);
    assert.equal(plan.requiresArchival, true);
    assert.deepEqual(plan.params, [48, 500]);
    assert.match(plan.sql, /WHERE status IN \('completed', 'failed', 'cancelled'\)/);
    assert.match(plan.sql, /FOR UPDATE SKIP LOCKED/);
    assert.match(plan.sql, /INSERT INTO scan_queue_archive/);
    assert.match(plan.sql, /ON CONFLICT \(id\) DO NOTHING/);
  });

  it('clamps batchLimit to 1..5000 and returns NOT CHECKED on invalid input', () => {
    assert.equal(planHotRowArchivalBatch({ finishedCount: 10, batchLimit: 0 }).batchLimit, 1);
    assert.equal(planHotRowArchivalBatch({ finishedCount: 10, batchLimit: -25 }).batchLimit, 1);
    assert.equal(planHotRowArchivalBatch({ finishedCount: 10000, batchLimit: 99999 }).batchLimit, 5000);
    assert.equal(planHotRowArchivalBatch({ finishedCount: 10000, batchLimit: 99999 }).totalBatches, 2);

    const invalidInputs = [
      null, { finishedCount: -1 }, { finishedCount: 1.5 }, { finishedCount: Number.NaN },
      { finishedCount: 10, olderThanHours: 0 }, { finishedCount: 10, batchLimit: Infinity },
      { finishedCount: 10, tableName: 'bad;sql' }, { finishedCount: 10, tableName: 'same', archiveTable: 'same' },
    ];
    for (const bad of invalidInputs) {
      const res = planHotRowArchivalBatch(bad);
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.sql, null);
      assert.equal(res.requiresArchival, false);
    }
  });
});

describe('GT-F.121 archiveFinishedScanQueueRows (unit control pairs)', () => {
  it('fails closed: null sql -> NOT CHECKED, below 192h floor or invalid batchLimit -> BLOCKED, DB error -> NOT CHECKED', async () => {
    assert.equal(MIN_ARCHIVE_AGE_HOURS, 192);
    assert.equal(DEFAULT_ARCHIVE_BATCH_LIMIT, 500);
    assert.equal(MAX_ARCHIVE_BATCH_LIMIT, 5000);

    const noDb = await archiveFinishedScanQueueRows(null);
    assert.deepEqual([noDb.status, noDb.moved, noDb.hasMore], ['NOT CHECKED', 0, false]);

    let touched = 0;
    const guardSql = async () => { touched += 1; return []; };
    for (const badOpts of [
      null,
      [],
      { olderThanHours: 191 },
      { olderThanHours: 0 },
      { olderThanHours: 192.5 },
      { olderThanHours: Number.NaN },
      { olderThanHours: Infinity },
      { olderThanHours: '192' },
      { batchLimit: 0 },
      { batchLimit: -5 },
      { batchLimit: 5001 },
      { batchLimit: 10.5 },
      { batchLimit: Number.NaN },
    ]) {
      const res = await archiveFinishedScanQueueRows(guardSql, badOpts);
      assert.equal(res.status, 'BLOCKED', `expected BLOCKED for ${JSON.stringify(badOpts)}`);
      assert.deepEqual([res.moved, res.hasMore], [0, false]);
    }
    assert.equal(touched, 0, 'invalid bounds must never hit the database');

    const dbErr = await archiveFinishedScanQueueRows(async () => { throw new Error('secret-db-host 10.0.0.5 down'); });
    assert.deepEqual([dbErr.status, dbErr.moved, dbErr.hasMore], ['NOT CHECKED', 0, false]);
    assert.doesNotMatch(dbErr.reason, /10\.0\.0\.5/);

    const badShape = await archiveFinishedScanQueueRows(async () => null);
    assert.deepEqual([badShape.status, badShape.moved, badShape.hasMore], ['NOT CHECKED', 0, false]);
  });

  it('control: valid mocked move returns PASSED with accurate moved/inserted counts and hasMore flag', async () => {
    const calls = [];
    const fakeSql = async (strings, ...values) => {
      calls.push({ sql: strings.join('?'), values });
      return calls.length === 1 ? [{ moved_count: 2, inserted_count: 1 }] : [{ moved_count: 1, inserted_count: 1 }];
    };

    const first = await archiveFinishedScanQueueRows(fakeSql, { olderThanHours: 192, batchLimit: 2 });
    assert.deepEqual(first, { status: 'PASSED', moved: 2, inserted: 1, hasMore: true, olderThanHours: 192, batchLimit: 2 });
    assert.deepEqual(calls[0].values, [192, 2]);
    assert.match(calls[0].sql, /FOR UPDATE SKIP LOCKED/);
    assert.match(calls[0].sql, /ON CONFLICT \(id\) DO NOTHING/);

    const second = await archiveFinishedScanQueueRows(fakeSql, { olderThanHours: 240, batchLimit: 2 });
    assert.deepEqual(second, { status: 'PASSED', moved: 1, inserted: 1, hasMore: false, olderThanHours: 240, batchLimit: 2 });
    assert.deepEqual(calls[1].values, [240, 2]);
  });
});
