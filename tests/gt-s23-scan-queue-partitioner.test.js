'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  computeTenantShardKey,
  planMonthlyPartitions,
  buildPartitionPlan,
  planPartitionRetentionDrop,
} = require('../src/core/scan-queue-partitioner');

describe('GT-S.23 scan-queue-partitioner', () => {
  describe('Control 1: deterministic shard key and uniform distribution', () => {
    it('hashes owner/repo deterministically regardless of case or repo suffix', () => {
      const a = computeTenantShardKey('CCantynz/GateTest');
      const b = computeTenantShardKey('ccantynz/gatetest');
      const c = computeTenantShardKey('CCantynz/OtherRepo');
      const d = computeTenantShardKey('  CCANTYNZ  ');

      for (const res of [a, b, c, d]) {
        assert.equal(res.status, 'ok');
        assert.equal(res.tenantKey, 'ccantynz');
        assert.equal(res.shardCount, 16);
        assert.ok(Number.isInteger(res.shardId) && res.shardId >= 0 && res.shardId < 16);
      }
      assert.equal(a.shardId, b.shardId);
      assert.equal(a.shardId, c.shardId);
      assert.equal(a.shardId, d.shardId);

      const single = computeTenantShardKey('ccantynz/gatetest', { shardCount: 1 });
      assert.equal(single.status, 'ok');
      assert.equal(single.shardId, 0);

      const maxShards = computeTenantShardKey('ccantynz/gatetest', { shardCount: 1024 });
      assert.equal(maxShards.status, 'ok');
      assert.ok(maxShards.shardId >= 0 && maxShards.shardId < 1024);
    });

    it('distributes 200 distinct orgs across all 16 shards without skew collapse', () => {
      const counts = new Array(16).fill(0);
      for (let i = 0; i < 200; i += 1) {
        const res = computeTenantShardKey(`org-${String(i).padStart(3, '0')}/service`, { shardCount: 16 });
        assert.equal(res.status, 'ok');
        counts[res.shardId] += 1;
      }
      const populated = counts.filter((n) => n > 0).length;
      const min = Math.min(...counts);
      const max = Math.max(...counts);
      assert.equal(populated, 16);
      assert.ok(min >= 3, `expected min shard count >= 3, got ${min}`);
      assert.ok(max <= 30, `expected max shard count <= 30, got ${max}`);
    });
  });

  describe('Control 2: declarative partition plan descriptors and SQL identifier safety', () => {
    it('plans consecutive UTC monthly partitions across year boundary and emits structured descriptors', () => {
      const plan = planMonthlyPartitions({ startDate: '2026-12-15T08:30:00Z', months: 3 });
      assert.equal(plan.status, 'ok');
      assert.equal(plan.tableName, 'scan_queue');
      assert.equal(plan.partitionBy, 'RANGE (created_at)');
      assert.equal(plan.migrationHome, 'website/migrations/schema/');
      assert.equal(plan.parentTableSpec.action, 'ensure-partitioned-parent-table');
      assert.equal(plan.parentTableSpec.partitionStrategy, 'RANGE');
      assert.equal(plan.parentTableSpec.partitionKey, 'created_at');
      assert.deepEqual(
        plan.parentTableSpec.columns.map((c) => c.name),
        ['id', 'repo_full_name', 'owner', 'shard_key', 'status', 'created_at'],
      );
      assert.deepEqual(
        plan.partitions.map((p) => p.partitionName),
        ['scan_queue_2026_12', 'scan_queue_2027_01', 'scan_queue_2027_02'],
      );
      assert.equal(plan.partitions[0].from, '2026-12-01T00:00:00.000Z');
      assert.equal(plan.partitions[0].to, '2027-01-01T00:00:00.000Z');

      const partPlan = buildPartitionPlan(plan.partitions[0]);
      assert.equal(partPlan.status, 'ok');
      assert.equal(partPlan.migrationHome, 'website/migrations/schema/');
      assert.deepEqual(partPlan.operation, {
        action: 'ensure-range-partition',
        tableName: 'scan_queue',
        partitionName: 'scan_queue_2026_12',
        rangeFrom: '2026-12-01T00:00:00.000Z',
        rangeTo: '2027-01-01T00:00:00.000Z',
        ifNotExists: true,
        indexSpec: {
          indexName: 'idx_scan_queue_2026_12_shard_status_created',
          tableName: 'scan_queue_2026_12',
          columns: ['shard_key', 'status', 'created_at'],
          ifNotExists: true,
        },
      });
      assert.equal(partPlan.operations.length, 1);
    });

    it('rejects hostile SQL injection table and partition identifiers fail-closed', () => {
      const hostile = ['scan_queue; DROP TABLE users;--', 'scan_queue" OR 1=1--', 'UPPER_TABLE', 'scan-queue', '1bad', ''];
      for (const bad of hostile) {
        const plan = planMonthlyPartitions({ startDate: '2026-12-01', months: 2, tableName: bad });
        assert.equal(plan.status, 'not_checked');
        assert.deepEqual(plan.partitions, []);
        assert.equal(plan.parentTableSpec, null);

        const partPlan = buildPartitionPlan({
          tableName: bad,
          partitionName: `${bad}_2026_12`,
          from: '2026-12-01T00:00:00.000Z',
          to: '2027-01-01T00:00:00.000Z',
        });
        assert.equal(partPlan.status, 'not_checked');
        assert.equal(partPlan.operation, null);
        assert.deepEqual(partPlan.operations, []);
      }
    });
  });

  describe('Control 3: retention drop safety', () => {
    it('detaches and drops only partitions strictly older than 90 days, never active or future', () => {
      const planned = planMonthlyPartitions({ startDate: '2026-07-01', months: 7 });
      assert.equal(planned.status, 'ok');
      const dropPlan = planPartitionRetentionDrop({
        existingPartitions: planned.partitions,
        retainDays: 90,
        now: '2026-12-15T12:00:00Z',
      });
      assert.equal(dropPlan.status, 'ok');
      assert.equal(dropPlan.migrationHome, 'website/migrations/schema/');
      assert.deepEqual(dropPlan.dropCandidates.map((p) => p.partitionName), ['scan_queue_2026_07', 'scan_queue_2026_08']);
      assert.deepEqual(
        dropPlan.retained.map((p) => p.partitionName),
        ['scan_queue_2026_09', 'scan_queue_2026_10', 'scan_queue_2026_11', 'scan_queue_2026_12', 'scan_queue_2027_01'],
      );
      assert.deepEqual(dropPlan.dropCandidates[0].operation, {
        action: 'detach-and-drop-partition',
        tableName: 'scan_queue',
        partitionName: 'scan_queue_2026_07',
        concurrently: true,
        ifExists: true,
      });
      assert.equal(dropPlan.operations.length, 2);
    });

    it('never drops current active month or future partitions even with minimal retainDays', () => {
      const planned = planMonthlyPartitions({ startDate: '2026-12-01', months: 2 });
      const dropPlan = planPartitionRetentionDrop({
        existingPartitions: planned.partitions,
        retainDays: 1,
        now: '2026-12-31T23:59:59Z',
      });
      assert.equal(dropPlan.status, 'ok');
      assert.deepEqual(dropPlan.dropCandidates, []);
      assert.deepEqual(dropPlan.operations, []);
      assert.equal(dropPlan.retained.length, 2);
    });
  });

  describe('Control 4: three-state honesty on malformed inputs', () => {
    it('returns status not_checked on malformed shard keys, dates, and bounds', () => {
      for (const bad of ['', '   ', null, 42, '/repo', 'owner/', 'a/b/c', 'owner; DROP TABLE scan_queue']) {
        const res = computeTenantShardKey(bad);
        assert.equal(res.status, 'not_checked');
        assert.equal(res.shardId, null);
      }
      for (const badCount of [0, -1, 1025, 2.5, '16', NaN]) {
        const res = computeTenantShardKey('ccantynz/gatetest', { shardCount: badCount });
        assert.equal(res.status, 'not_checked');
        assert.equal(res.shardId, null);
      }
      assert.equal(planMonthlyPartitions({ startDate: '2026-02-31', months: 2 }).status, 'not_checked');
      assert.equal(planMonthlyPartitions({ startDate: 'not-a-date', months: 2 }).status, 'not_checked');
      assert.equal(planMonthlyPartitions({ startDate: '2026-12-01', months: 0 }).status, 'not_checked');
      assert.equal(planMonthlyPartitions({ startDate: '2026-12-01', months: 61 }).status, 'not_checked');
    });

    it('returns status not_checked with zero operations when any existing partition metadata is invalid', () => {
      const valid = planMonthlyPartitions({ startDate: '2026-07-01', months: 1 }).partitions[0];
      const badCases = [
        { ...valid, partitionName: 'scan_queue_2026_07; DROP TABLE users;--' },
        { ...valid, partitionName: 'other_table_2026_07' },
        { ...valid, from: '2026-08-01T00:00:00Z', to: '2026-07-01T00:00:00Z' },
        { ...valid, to: 'invalid-date' },
      ];
      for (const bad of badCases) {
        const res = planPartitionRetentionDrop({ existingPartitions: [valid, bad], retainDays: 90, now: '2026-12-15T00:00:00Z' });
        assert.equal(res.status, 'not_checked');
        assert.deepEqual(res.dropCandidates, []);
        assert.deepEqual(res.operations, []);
      }
      assert.equal(
        planPartitionRetentionDrop({ existingPartitions: [valid, valid], retainDays: 90, now: '2026-12-15T00:00:00Z' }).status,
        'not_checked',
      );
      assert.equal(planPartitionRetentionDrop({ existingPartitions: null, now: '2026-12-15T00:00:00Z' }).status, 'not_checked');
      assert.equal(planPartitionRetentionDrop({ existingPartitions: [], retainDays: 0, now: '2026-12-15T00:00:00Z' }).status, 'not_checked');
      assert.equal(planPartitionRetentionDrop({ existingPartitions: [], retainDays: 90, now: 'bad-now' }).status, 'not_checked');
    });
  });
});
