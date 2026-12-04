'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  evaluateQueueVacuumHealth,
  buildQueueVacuumHardeningSql,
  planHotRowArchivalBatch,
  isValidPgIdentifier,
} = require('../src/core/queue-vacuum-health');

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

describe('GT-F.121 buildQueueVacuumHardeningSql', () => {
  it('generates idempotent partial index, autovacuum tuning, archive table, and idle timeout DDL', () => {
    const ddl = buildQueueVacuumHardeningSql();
    assert.equal(
      ddl.partialIndexSql,
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_scan_queue_pending ON scan_queue (created_at, id) WHERE status = 'pending';",
    );
    assert.match(ddl.autovacuumSql, /autovacuum_vacuum_scale_factor = 0\.05/);
    assert.match(ddl.autovacuumSql, /autovacuum_analyze_scale_factor = 0\.02/);
    assert.match(ddl.archiveTableSql, /CREATE TABLE IF NOT EXISTS scan_queue_archive/);
    assert.equal(ddl.idleInTxTimeoutSql, "SET idle_in_transaction_session_timeout = '60000ms';");
    assert.equal(ddl.statements.length, 4);

    const longName = `q_${'a'.repeat(60)}`;
    const withRole = buildQueueVacuumHardeningSql({
      tableName: longName, archiveTable: 'q_archive', idleInTxTimeoutMs: 45000, roleName: 'app_web',
    });
    assert.ok(withRole.indexName.length <= 63);
    assert.equal(withRole.idleInTxTimeoutSql, "ALTER ROLE app_web SET idle_in_transaction_session_timeout = '45000ms';");
  });

  it('rejects SQL injection attempts, identical archive table, and invalid timeout values', () => {
    const badNames = [
      'scan_queue; DROP TABLE users;--', "scan_queue' OR '1'='1", 'public.scan_queue',
      '123_queue', 'ScanQueue', 'scan-queue', '', 'a'.repeat(64),
    ];
    for (const name of badNames) {
      assert.equal(isValidPgIdentifier(name), false);
      assert.throws(() => buildQueueVacuumHardeningSql({ tableName: name }), /Invalid PostgreSQL identifier/);
      assert.throws(() => buildQueueVacuumHardeningSql({ archiveTable: name }), /Invalid PostgreSQL identifier/);
    }
    assert.throws(() => buildQueueVacuumHardeningSql({ tableName: 'q', archiveTable: 'q' }), /must differ/);
    assert.throws(() => buildQueueVacuumHardeningSql({ roleName: 'bad;role' }), /Invalid PostgreSQL identifier/);
    assert.throws(() => buildQueueVacuumHardeningSql({ idleInTxTimeoutMs: 500 }), /idleInTxTimeoutMs/);
    assert.throws(() => buildQueueVacuumHardeningSql({ idleInTxTimeoutMs: 4000000 }), /idleInTxTimeoutMs/);
    assert.throws(() => buildQueueVacuumHardeningSql({ idleInTxTimeoutMs: Number.NaN }), /idleInTxTimeoutMs/);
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
