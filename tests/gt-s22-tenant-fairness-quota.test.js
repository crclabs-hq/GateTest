'use strict';

// GT-S.22 / GT-F.122 — Per-tenant fairness, concurrency caps, and three-state
// quota verdicts. Control-pair proof: one tenant's burst does not raise another
// tenant's p95 claim wait, capped tenants never monopolize slots, and unreadable
// quota stores fail closed as `not_checked`.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  selectNextFairJob,
  evaluateTenantQuota,
  simulateFairnessP95,
} = require('../src/core/tenant-fairness-quota');

function buildBurstWorkload(burstCountA, countB) {
  const jobs = [];
  for (let i = 0; i < burstCountA; i += 1) jobs.push({ id: `a-${i + 1}`, tenantId: 'tenant-a', queuedAt: 0 });
  for (let j = 0; j < countB; j += 1) jobs.push({ id: `b-${j + 1}`, tenantId: 'tenant-b', queuedAt: 1 });
  return jobs;
}

describe('GT-S.22 per-tenant fairness scheduler and quota evaluator', () => {
  describe('Control 1: burst isolation proof (FIFO starvation vs fair round-robin)', () => {
    it('keeps tenant-b p95 claim wait bounded and invariant under tenant-a bursts', () => {
      const burst40 = simulateFairnessP95({
        jobs: buildBurstWorkload(40, 5),
        globalConcurrency: 4,
        perTenantCap: 2,
        avgDurationMs: 1000,
      });
      assert.equal(burst40.fifo.completedCount, 45);
      assert.equal(burst40.fair.completedCount, 45);

      const fifoP95 = burst40.fifo.byTenant['tenant-b'].p95WaitMs;
      const fairP95 = burst40.fair.byTenant['tenant-b'].p95WaitMs;
      assert.equal(fifoP95, 10999, 'control: naive FIFO starves tenant-b behind all 40 tenant-a jobs');
      assert.equal(fairP95, 2000, 'fair scheduler bounds tenant-b p95 wait via per-tenant cap + round-robin');
      assert.ok(fairP95 * 5 < fifoP95, `expected >5x reduction (fair=${fairP95}ms vs fifo=${fifoP95}ms)`);

      const burst120 = simulateFairnessP95({
        jobs: buildBurstWorkload(120, 5),
        globalConcurrency: 4,
        perTenantCap: 2,
        avgDurationMs: 1000,
      });
      assert.equal(
        burst120.fair.byTenant['tenant-b'].p95WaitMs,
        fairP95,
        'tripling tenant-a burst from 40 to 120 must not raise tenant-b fair p95 wait',
      );
      assert.ok(
        burst120.fifo.byTenant['tenant-b'].p95WaitMs > fifoP95 * 2.5,
        'control: FIFO p95 wait explodes linearly with tenant-a burst size',
      );
    });

    it('claims tenant-b within the first two claims against a 50-job tenant-a enqueue', () => {
      const pending = buildBurstWorkload(50, 1);
      const active = {};
      const lastClaimed = {};

      const first = selectNextFairJob({
        pendingJobs: pending, activeCountByTenant: active, lastClaimedAtByTenant: lastClaimed,
        globalConcurrency: 4, perTenantCap: 2,
      });
      assert.equal(first.tenant, 'tenant-a');
      assert.equal(first.job.id, 'a-1');
      active[first.tenant] = 1;
      lastClaimed[first.tenant] = 1;

      const second = selectNextFairJob({
        pendingJobs: pending.filter((j) => j.id !== first.job.id),
        activeCountByTenant: active, lastClaimedAtByTenant: lastClaimed,
        globalConcurrency: 4, perTenantCap: 2,
      });
      assert.equal(second.tenant, 'tenant-b', 'unserved tenant-b must win the second claim');
      assert.equal(second.job.id, 'b-1');
    });
  });

  describe('Control 2: per-tenant concurrency cap and round-robin ordering', () => {
    it('defers a capped tenant even when global slots remain free, and serves another tenant immediately', () => {
      const res = selectNextFairJob({
        pendingJobs: [
          { id: 'a-old', tenantId: 'tenant-a', queuedAt: 10 },
          { id: 'b-new', tenantId: 'tenant-b', queuedAt: 50 },
        ],
        activeCountByTenant: { 'tenant-a': 2, 'tenant-b': 0 },
        lastClaimedAtByTenant: { 'tenant-a': 5, 'tenant-b': 100 },
        globalConcurrency: 4,
        perTenantCap: 2,
      });
      assert.equal(res.reason, 'selected');
      assert.equal(res.tenant, 'tenant-b');
      assert.equal(res.job.id, 'b-new');
      assert.deepEqual(res.deferredByCap, ['tenant-a']);

      const onlyCapped = selectNextFairJob({
        pendingJobs: [{ id: 'a-old', tenantId: 'tenant-a', queuedAt: 10 }],
        activeCountByTenant: { 'tenant-a': 2 },
        globalConcurrency: 4,
        perTenantCap: 2,
      });
      assert.equal(onlyCapped.job, null);
      assert.equal(onlyCapped.reason, 'all_pending_tenants_at_cap');
      assert.deepEqual(onlyCapped.deferredByCap, ['tenant-a']);
    });

    it('serves an uncapped tenant when slots are available and stops at global concurrency cap', () => {
      const underCap = selectNextFairJob({
        pendingJobs: [
          { id: 'a-2', tenantId: 'tenant-a', queuedAt: 20 },
          { id: 'a-1', tenantId: 'tenant-a', queuedAt: 10 },
        ],
        activeCountByTenant: new Map([['tenant-a', 1]]),
        lastClaimedAtByTenant: new Map([['tenant-a', 100]]),
        globalConcurrency: 4,
        perTenantCap: 2,
      });
      assert.equal(underCap.reason, 'selected');
      assert.equal(underCap.job.id, 'a-1', 'picks oldest queuedAt within the selected tenant');
      assert.deepEqual(underCap.deferredByCap, []);

      const globalFull = selectNextFairJob({
        pendingJobs: [{ id: 'c-1', tenantId: 'tenant-c', queuedAt: 1 }],
        activeCountByTenant: { 'tenant-a': 2, 'tenant-b': 2 },
        globalConcurrency: 4,
        perTenantCap: 2,
      });
      assert.equal(globalFull.job, null);
      assert.equal(globalFull.reason, 'global_concurrency_exhausted');
    });

    it('breaks round-robin ties deterministically by least-recently-served then oldest queuedAt', () => {
      const res = selectNextFairJob({
        pendingJobs: [
          { id: 'a-1', tenantId: 'tenant-a', queuedAt: 1 },
          { id: 'b-1', tenantId: 'tenant-b', queuedAt: 50 },
        ],
        activeCountByTenant: { 'tenant-a': 0, 'tenant-b': 0 },
        lastClaimedAtByTenant: { 'tenant-a': 200, 'tenant-b': 100 },
        globalConcurrency: 4,
        perTenantCap: 2,
      });
      assert.equal(res.tenant, 'tenant-b', 'tenant-b was served less recently (100 < 200)');
    });
  });

  describe('Control 3: three-state quota verdict and not_checked honesty', () => {
    it('allows under-quota tenants and blocks at/over quota with exact remaining count', () => {
      const ok = evaluateTenantQuota({ tenantId: 'tenant-a', usageToday: 12, dailyLimit: 50, storeReadable: true });
      assert.equal(ok.allowed, true);
      assert.equal(ok.status, 'ok');
      assert.equal(ok.checked, true);
      assert.equal(ok.remaining, 38);

      const atLimit = evaluateTenantQuota({ tenantId: 'tenant-a', usageToday: 50, dailyLimit: 50 });
      assert.equal(atLimit.allowed, false);
      assert.equal(atLimit.status, 'quota_exceeded');
      assert.equal(atLimit.checked, true);
      assert.equal(atLimit.remaining, 0);

      const overLimit = evaluateTenantQuota({ tenantId: 'tenant-a', usageToday: 65, dailyLimit: 50 });
      assert.equal(overLimit.allowed, false);
      assert.equal(overLimit.status, 'quota_exceeded');
      assert.equal(overLimit.remaining, 0);
    });

    it('fails closed with status not_checked when quota store is unreadable or metrics are invalid', () => {
      const unreadable = evaluateTenantQuota({ tenantId: 'tenant-a', usageToday: 0, dailyLimit: 100, storeReadable: false });
      assert.equal(unreadable.allowed, false);
      assert.equal(unreadable.status, 'not_checked');
      assert.equal(unreadable.checked, false);
      assert.equal(unreadable.reason, 'quota_store_unreadable');

      const invalidMetric = evaluateTenantQuota({ tenantId: 'tenant-a', usageToday: Number.NaN, dailyLimit: 100 });
      assert.equal(invalidMetric.allowed, false);
      assert.equal(invalidMetric.status, 'not_checked');
      assert.equal(invalidMetric.checked, false);
      assert.equal(invalidMetric.reason, 'invalid_quota_metrics');

      const missingTenant = evaluateTenantQuota({ tenantId: '', usageToday: 0, dailyLimit: 100 });
      assert.equal(missingTenant.allowed, false);
      assert.equal(missingTenant.status, 'not_checked');
      assert.equal(missingTenant.reason, 'invalid_tenant_id');
    });
  });
});
