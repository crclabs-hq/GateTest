'use strict';

/**
 * Control-pair tests for GT-F.278 / KI 216:
 * Deterministic LPT test sharding and honest partial-sweep reporting on loaded machines.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  VERDICT,
  partitionTestFilesIntoShards,
  summarizeSweepExecution,
  formatSweepSummaryLine,
} = require('../src/core/sweep-shard-reporter');

function makeFileList(count) {
  return Array.from({ length: count }, (_, i) => `tests/suite-${String(i + 1).padStart(2, '0')}.test.js`);
}

describe('GT-F.278 Control 1: deterministic LPT sharding balances uneven test durations', () => {
  it('partitions 20 uneven files across 4 shards with zero drops, zero duplicates, and balanced load', () => {
    const files = makeFileList(20);
    const weights = [
      9000, 8200, 7400, 6800, 5200,
      4600, 4100, 3500, 2900, 2400,
      1900, 1600, 1400, 1200, 1000,
      800, 700, 600, 500, 400,
    ];
    const timingsByFile = Object.fromEntries(files.map((f, i) => [f, weights[i]]));

    const plan = partitionTestFilesIntoShards(files, { shardCount: 4, timingsByFile });
    assert.equal(plan.shardCount, 4);
    assert.equal(plan.totalFiles, 20);
    assert.equal(plan.shards.length, 4);

    const flattened = plan.shards.flatMap((s) => s.files);
    assert.equal(flattened.length, 20, 'every input file must appear once');
    assert.equal(new Set(flattened).size, 20, 'zero duplicate assignments across shards');
    assert.deepEqual([...flattened].sort(), [...files].sort(), 'exact coverage of all 20 files');

    const totalMs = weights.reduce((a, b) => a + b, 0);
    const idealPerShard = totalMs / 4;
    assert.equal(plan.totalEstimatedMs, totalMs);
    assert.ok(
      plan.maxShardMs <= idealPerShard + 500,
      `expected balanced max shard <= ${idealPerShard + 500}ms, got ${plan.maxShardMs}ms`,
    );
    assert.ok(plan.imbalanceMs <= 600, `expected tight shard imbalance <= 600ms, got ${plan.imbalanceMs}ms`);
  });

  it('produces identical shards regardless of input order and falls back to lexical order without timings', () => {
    const files = makeFileList(12);
    const reversed = [...files].reverse();
    const timingsByFile = { [files[0]]: 4000, [files[5]]: 2500 };

    const planA = partitionTestFilesIntoShards(files, { shardCount: 3, timingsByFile });
    const planB = partitionTestFilesIntoShards(reversed, { shardCount: 3, timingsByFile });
    assert.deepEqual(planA, planB, 'LPT sharding must be 100% deterministic across input orderings');

    const noTimingsA = partitionTestFilesIntoShards(files, { shardCount: 3 });
    const noTimingsB = partitionTestFilesIntoShards(reversed, { shardCount: 3 });
    assert.deepEqual(noTimingsA, noTimingsB);
    assert.equal(noTimingsA.imbalanceMs, 0);
  });

  it('rejects invalid shardCount and deduplicates repeated file paths safely', () => {
    assert.throws(() => partitionTestFilesIntoShards(['a.test.js'], { shardCount: 0 }), RangeError);
    assert.throws(() => partitionTestFilesIntoShards(['a.test.js'], { shardCount: -2 }), RangeError);
    assert.throws(() => partitionTestFilesIntoShards(['a.test.js'], { shardCount: 1.5 }), RangeError);

    const deduped = partitionTestFilesIntoShards(['b.test.js', 'a.test.js', 'b.test.js'], { shardCount: 2 });
    assert.equal(deduped.totalFiles, 2);
    assert.deepEqual(deduped.shards.flatMap((s) => s.files).sort(), ['a.test.js', 'b.test.js']);
  });
});

describe('GT-F.278 Control 2: full clean sweep reports PASSED', () => {
  it('returns PASSED only when all 10/10 files finished cleanly with zero failures', () => {
    const files = makeFileList(10);
    const fileResults = files.map((file) => ({ file, status: 'passed' }));

    const summary = summarizeSweepExecution({ totalFiles: 10, fileResults, timedOut: false, deadlineMs: 60000 });
    assert.equal(summary.verdict, VERDICT.PASSED);
    assert.equal(summary.finishedCount, 10);
    assert.equal(summary.totalFiles, 10);
    assert.equal(summary.passedCount, 10);
    assert.equal(summary.failedCount, 0);
    assert.equal(summary.notRunCount, 0);
    assert.equal(summary.timedOut, false);

    const line = formatSweepSummaryLine(summary);
    assert.ok(line.startsWith('SWEEP PASSED: 10/10 finished, 0 not checked'), line);
  });
});

describe('GT-F.278 Control 3: partial / loaded-machine cutoff reports PARTIAL_NOT_CHECKED', () => {
  it('refuses PASSED when 7/10 files pass and 3 never run before deadline', () => {
    const files = makeFileList(10);
    const fileResults = files.slice(0, 7).map((file) => ({ file, status: 'passed' }));
    const summary = summarizeSweepExecution({
      totalFiles: 10,
      expectedFiles: files,
      fileResults,
      timedOut: true,
      deadlineMs: 45000,
    });

    assert.equal(summary.verdict, VERDICT.PARTIAL_NOT_CHECKED);
    assert.notEqual(summary.verdict, VERDICT.PASSED);
    assert.equal(summary.finishedCount, 7);
    assert.equal(summary.totalFiles, 10);
    assert.equal(summary.notRunCount, 3);
    assert.deepEqual(summary.notRunFiles, files.slice(7));
    assert.match(summary.reason, /7\/10 finished, 3 not checked/);

    const oneLine = formatSweepSummaryLine(summary);
    assert.match(oneLine, /SWEEP PARTIAL_NOT_CHECKED: 7\/10 finished, 3 not checked/);
    assert.match(oneLine, /deadline 45000ms/);

    const multiLine = formatSweepSummaryLine(summary, { multiline: true });
    assert.match(multiLine, /Reason: Sweep incomplete after 45000ms deadline: 7\/10 finished, 3 not checked/);
    assert.match(multiLine, /Not run \(3\): tests\/suite-08\.test\.js, tests\/suite-09\.test\.js, tests\/suite-10\.test\.js/);
  });

  it('refuses PASSED when unstarted files are omitted, when timedOut=true at 10/10, or on 0/0', () => {
    const files = makeFileList(10);
    const omitted = summarizeSweepExecution({
      totalFiles: 10,
      fileResults: files.slice(0, 7).map((file) => ({ file, status: 'pass' })),
    });
    assert.equal(omitted.verdict, VERDICT.PARTIAL_NOT_CHECKED);
    assert.equal(omitted.finishedCount, 7);
    assert.equal(omitted.notRunCount, 3);
    assert.equal(omitted.unaccountedNotRunCount, 3);
    assert.match(formatSweepSummaryLine(omitted), /7\/10 finished, 3 not checked/);

    const timedOutAllRan = summarizeSweepExecution({
      totalFiles: 10,
      fileResults: files.map((file) => ({ file, status: 'passed' })),
      timedOut: true,
      deadlineMs: 30000,
    });
    assert.equal(timedOutAllRan.verdict, VERDICT.PARTIAL_NOT_CHECKED);

    const emptySuite = summarizeSweepExecution({ totalFiles: 0, fileResults: [] });
    assert.equal(emptySuite.verdict, VERDICT.PARTIAL_NOT_CHECKED);
  });
});

describe('GT-F.278 Control 4: failing file reports FAILED', () => {
  it('returns FAILED when 1 of 10 files fails', () => {
    const files = makeFileList(10);
    const fileResults = files.map((file, i) => ({ file, status: i === 3 ? 'failed' : 'passed' }));

    const summary = summarizeSweepExecution({ totalFiles: 10, fileResults });
    assert.equal(summary.verdict, VERDICT.FAILED);
    assert.equal(summary.finishedCount, 10);
    assert.equal(summary.passedCount, 9);
    assert.equal(summary.failedCount, 1);
    assert.deepEqual(summary.failedFiles, ['tests/suite-04.test.js']);

    const multi = formatSweepSummaryLine(summary, { multiline: true });
    assert.match(multi, /SWEEP FAILED: 10\/10 finished, 0 not checked \(9 passed, 1 failed, 0 timed out\)/);
    assert.match(multi, /Failed \(1\): tests\/suite-04\.test\.js/);
  });

  it('keeps FAILED verdict even when a loaded-machine cutoff also leaves files unstarted', () => {
    const files = makeFileList(10);
    const fileResults = [
      ...files.slice(0, 5).map((file) => ({ file, status: 'passed' })),
      { file: files[5], status: 'fail' },
    ];
    const summary = summarizeSweepExecution({
      totalFiles: 10,
      expectedFiles: files,
      fileResults,
      timedOut: true,
      deadlineMs: 60000,
    });
    assert.equal(summary.verdict, VERDICT.FAILED);
    assert.equal(summary.finishedCount, 6);
    assert.equal(summary.notRunCount, 4);
    assert.match(formatSweepSummaryLine(summary), /SWEEP FAILED: 6\/10 finished, 4 not checked/);
  });
});
