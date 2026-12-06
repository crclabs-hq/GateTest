'use strict';

// Control-pair tests for [GT-4.6] src/core/compute-metering-tier.js:
// deterministic tier assignment, usage_events normalization, and per-tenant rollup.

const { describe, it } = require('node:test');
const assert = require('assert/strict');

const {
  PLATFORM_LIMITS,
  COMPUTE_SIZE_TIERS,
  assignScanComputeTier,
  buildComputeUsageEvent,
  summarizeTenantComputeUsage,
} = require('../src/core/compute-metering-tier');

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

describe('[GT-4.6] COMPUTE_SIZE_TIERS & assignScanComputeTier (control pairs)', () => {
  it('deterministically assigns small, medium, large, and xl with frozen tier specs', () => {
    const cases = [
      [{ fileCount: 120, totalBytes: 5 * MIB }, 'small', 1, 1024, 180000, 1],
      [{ fileCount: 500, totalBytes: 25 * MIB }, 'small', 1, 1024, 180000, 1],
      [{ fileCount: 501, totalBytes: 10 * MIB }, 'medium', 2, 2048, 360000, 2],
      [{ fileCount: 400, totalBytes: 160 * MIB }, 'large', 4, 4096, 600000, 4],
      [{ fileCount: 25000, totalBytes: 600 * MIB }, 'xl', 8, 8192, 900000, 8],
      [{ fileCount: PLATFORM_LIMITS.maxFiles, totalBytes: PLATFORM_LIMITS.maxBytes }, 'xl', 8, 8192, 900000, 8],
    ];
    for (const [input, size, vcpu, memoryMb, timeoutMs, unitWeight] of cases) {
      const res = assignScanComputeTier(input);
      assert.equal(res.status, 'PASSED');
      assert.equal(res.size, size);
      assert.deepEqual(
        [res.tier.vcpu, res.tier.memoryMb, res.tier.timeoutMs, res.tier.unitWeight, Object.isFrozen(res.tier)],
        [vcpu, memoryMb, timeoutMs, unitWeight, true],
      );
    }
    assert.equal(Object.isFrozen(COMPUTE_SIZE_TIERS), true);
  });

  it('CONTROL PAIR: requiresBrowser promotes small to medium without shrinking larger tiers', () => {
    const withoutBrowser = assignScanComputeTier({ fileCount: 50, totalBytes: 2 * MIB, requiresBrowser: false });
    const withBrowser = assignScanComputeTier({ fileCount: 50, totalBytes: 2 * MIB, requiresBrowser: true });
    const largeBrowser = assignScanComputeTier({ fileCount: 8000, totalBytes: 200 * MIB, requiresBrowser: true });
    assert.equal(withoutBrowser.size, 'small');
    assert.equal(withBrowser.size, 'medium');
    assert.equal(withBrowser.requiresBrowser, true);
    assert.equal(largeBrowser.size, 'large');
  });

  it('BLOCKED: rejects repositories exceeding platform maxFiles or maxBytes ceiling', () => {
    const tooManyFiles = assignScanComputeTier({ fileCount: PLATFORM_LIMITS.maxFiles + 1, totalBytes: MIB });
    const tooManyBytes = assignScanComputeTier({ fileCount: 10, totalBytes: GIB + 1 });
    assert.equal(tooManyFiles.status, 'BLOCKED');
    assert.equal(tooManyFiles.tier, null);
    assert.match(tooManyFiles.reason, /ceiling/);
    assert.equal(tooManyBytes.status, 'BLOCKED');
    assert.equal(tooManyBytes.tier, null);
  });

  it('NOT CHECKED: refuses negative, fractional, non-finite, or malformed inputs', () => {
    const badInputs = [
      null, undefined,
      { fileCount: -1, totalBytes: 100 }, { fileCount: 1.5, totalBytes: 100 },
      { fileCount: 10, totalBytes: -5 }, { fileCount: 10, totalBytes: Number.NaN },
      { fileCount: 10, totalBytes: Number.POSITIVE_INFINITY }, { fileCount: 10, totalBytes: 100, requiresBrowser: 'yes' },
    ];
    for (const input of badInputs) {
      const res = assignScanComputeTier(input);
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.tier, null);
      assert.ok(res.reason);
    }
  });
});

describe('[GT-4.6] buildComputeUsageEvent (control pairs)', () => {
  it('normalizes valid scan metrics, rounds deterministically, and ignores spoofed tier weight', () => {
    const res = buildComputeUsageEvent({
      scanId: '  scan-001 ', tenantId: 'em:abc123', tier: { size: 'medium', unitWeight: 999 },
      durationMs: 12345.6, cpuMs: 9876.4, peakRssMb: 512.346, exitStatus: 'PASSED',
    });
    assert.equal(res.status, 'PASSED');
    assert.equal(res.runaway, false);
    assert.deepEqual(res.event, {
      scan_id: 'scan-001', tenant_id: 'em:abc123', assigned_size: 'medium',
      duration_ms: 12346, cpu_ms: 9876, peak_rss_mb: 512.35, compute_units: 24.692, exit_status: 'PASSED',
    });
  });

  it('CONTROL PAIR: flags runaway when durationMs > tier.timeoutMs and stays quiet at exact timeout', () => {
    const atLimit = buildComputeUsageEvent({
      scanId: 'scan-ok', tenantId: 'em:t1', tier: 'small',
      durationMs: 180000, cpuMs: 90000, peakRssMb: 400, exitStatus: 'PASSED',
    });
    const overLimit = buildComputeUsageEvent({
      scanId: 'scan-over', tenantId: 'em:t1', tier: 'small',
      durationMs: 180001, cpuMs: 90000, peakRssMb: 400, exitStatus: 'TIMEOUT',
    });
    assert.equal(atLimit.runaway, false);
    assert.equal(overLimit.runaway, true);
  });

  it('NOT CHECKED: refuses negative, non-finite, or invalid metrics', () => {
    const base = {
      scanId: 'scan-1', tenantId: 'em:t1', tier: 'small',
      durationMs: 5000, cpuMs: 2500, peakRssMb: 256, exitStatus: 'PASSED',
    };
    const bad = [
      null, { ...base, scanId: '   ' }, { ...base, tenantId: '' }, { ...base, tier: 'xxl' },
      { ...base, durationMs: -1 }, { ...base, cpuMs: Number.NaN },
      { ...base, peakRssMb: Number.POSITIVE_INFINITY }, { ...base, exitStatus: 'UNKNOWN' },
    ];
    for (const item of bad) {
      const res = buildComputeUsageEvent(item);
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.event, null);
    }
  });
});

describe('[GT-4.6] summarizeTenantComputeUsage (control pairs)', () => {
  const mk = (scanId, tier, durationMs, tenantId = 'em:tenant-a') => buildComputeUsageEvent({
    scanId, tenantId, tier, durationMs, cpuMs: Math.round(durationMs * 0.6), peakRssMb: 300, exitStatus: 'PASSED',
  }).event;

  it('PASSED (negative control): sums customer scans accurately with p50/p95 and tier breakdown', () => {
    const events = [
      mk('s1', 'small', 10000), mk('s2', 'medium', 20000),
      mk('s3', 'large', 30000), mk('s4', 'xl', 40000), mk('s5', 'small', 100000),
    ];
    const sum = summarizeTenantComputeUsage(events, { monthlyUnitBudget: 1000 });
    assert.equal(sum.status, 'PASSED');
    assert.equal(sum.tenantId, 'em:tenant-a');
    assert.deepEqual(
      [sum.scanCount, sum.totalComputeUnits, sum.totalDurationMs, sum.p50DurationMs, sum.p95DurationMs, sum.utilizationPct],
      [5, 590, 200000, 30000, 100000, 59],
    );
    assert.equal(sum.overBudget, false);
    assert.equal(sum.runawayCount, 0);
    assert.deepEqual(sum.tierBreakdown.small, { count: 2, durationMs: 110000, computeUnits: 110 });
    assert.deepEqual(sum.tierBreakdown.xl, { count: 1, durationMs: 40000, computeUnits: 320 });

    const empty = summarizeTenantComputeUsage([], { monthlyUnitBudget: 500 });
    assert.equal(empty.status, 'PASSED');
    assert.equal(empty.scanCount, 0);
    assert.equal(empty.totalComputeUnits, 0);
  });

  it('BLOCKED (positive controls): triggers on over-budget usage and on runaway scans', () => {
    const over = summarizeTenantComputeUsage([mk('s1', 'xl', 100000)], { monthlyUnitBudget: 500 });
    assert.equal(over.status, 'BLOCKED');
    assert.equal(over.overBudget, true);
    assert.equal(over.utilizationPct, 160);
    assert.equal(over.runawayCount, 0);

    const runaway = summarizeTenantComputeUsage([mk('s-runaway', 'small', 180500)], { monthlyUnitBudget: 10000 });
    assert.equal(runaway.status, 'BLOCKED');
    assert.equal(runaway.overBudget, false);
    assert.equal(runaway.runawayCount, 1);
    assert.deepEqual(runaway.runawayScanIds, ['s-runaway']);
  });

  it('NOT CHECKED: fails closed on invalid budget, corrupted events, or mixed tenants', () => {
    const valid = mk('s1', 'small', 10000, 'em:tenant-a');
    const otherTenant = mk('s2', 'small', 10000, 'em:tenant-b');
    assert.equal(summarizeTenantComputeUsage('bad', { monthlyUnitBudget: 100 }).status, 'NOT CHECKED');
    assert.equal(summarizeTenantComputeUsage([valid], { monthlyUnitBudget: 0 }).status, 'NOT CHECKED');
    assert.equal(summarizeTenantComputeUsage([valid], { monthlyUnitBudget: Number.NaN }).status, 'NOT CHECKED');
    assert.equal(summarizeTenantComputeUsage([{ ...valid, duration_ms: -5 }], { monthlyUnitBudget: 100 }).status, 'NOT CHECKED');
    assert.equal(summarizeTenantComputeUsage([valid, otherTenant], { monthlyUnitBudget: 1000 }).status, 'NOT CHECKED');
  });
});
