'use strict';

/**
 * Control-pair tests for GT-F.278 / KI 216:
 * Deterministic LPT test sharding and honest partial-sweep reporting on loaded machines.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const {
  VERDICT,
  partitionTestFilesIntoShards,
  summarizeSweepExecution,
  formatSweepSummaryLine,
} = require('../src/core/sweep-shard-reporter');
const { selectShard } = require('../scripts/lib/test-shards');

const ROOT = path.resolve(__dirname, '..');
const RUN_TESTS = path.join(ROOT, 'scripts', 'run-tests.js');
const SWEEP_SCRIPTS = path.join(ROOT, '.claude', 'scripts');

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

describe('GT-F.278 Production Wiring: scripts/lib/test-shards.js, scripts/run-tests.js, and .claude/scripts/sweep.sh', () => {
  it('selectShard balances uneven files via LPT when timingsByFile is supplied', () => {
    const files = ['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js'];
    const timingsByFile = { 'a.test.js': 5000, 'b.test.js': 4500, 'c.test.js': 1000, 'd.test.js': 500 };
    const s1 = selectShard(files, '1/2', { timingsByFile });
    const s2 = selectShard(files, '2/2', { timingsByFile });
    assert.deepEqual([...s1, ...s2].sort(), files);
    const sum = (list) => list.reduce((acc, f) => acc + timingsByFile[f], 0);
    assert.equal(sum(s1), 5500, `expected balanced shard 1 (5500ms), got ${sum(s1)}ms (${s1.join(',')})`);
    assert.equal(sum(s2), 5500, `expected balanced shard 2 (5500ms), got ${sum(s2)}ms (${s2.join(',')})`);
  });

  it('run-tests.js --deadline-ms stops cleanly on a slow file and prints SWEEP PARTIAL_NOT_CHECKED (exit 2, never PASSED)', () => {
    const dir = makeTempDir('gt-f278-deadline-');
    const fast = path.join(dir, 'a-fast.test.js');
    const slow = path.join(dir, 'b-slow.test.js');
    const queued = path.join(dir, 'c-queued.test.js');
    fs.writeFileSync(fast, "const { test } = require('node:test'); test('fast', () => {});\n");
    fs.writeFileSync(slow, "const { test } = require('node:test'); test('slow', async () => { await new Promise((r) => setTimeout(r, 15000)); });\n");
    fs.writeFileSync(queued, "const { test } = require('node:test'); test('queued', () => {});\n");

    const r = spawnSync(
      process.execPath,
      [RUN_TESTS, '--concurrency', '1', '--timeout', '20000', '--file-timeout', '20000', '--deadline-ms', '1500', '--heartbeat', '0', fast, slow, queued],
      { cwd: dir, encoding: 'utf8', timeout: 15000 },
    );
    const out = `${r.stdout}\n${r.stderr}`;
    assert.equal(r.status, 2, out);
    assert.match(out, /SWEEP PARTIAL_NOT_CHECKED: 1\/3 finished, 2 not checked \(1 passed, 0 failed, 1 timed out, deadline 1500ms\)/);
    assert.match(out, /Timed out \(1\): .*b-slow\.test\.js/);
    assert.match(out, /Not run \(1\): .*c-queued\.test\.js/);
    assert.doesNotMatch(out, /SUITE: PASSED/);
  });

  it('run-tests.js --deadline-ms reports SWEEP FAILED (exit 1) when a completed file failed before cutoff', () => {
    const dir = makeTempDir('gt-f278-deadline-fail-');
    const bad = path.join(dir, 'a-fail.test.js');
    const slow = path.join(dir, 'b-slow.test.js');
    fs.writeFileSync(bad, "const { test } = require('node:test'); const assert = require('node:assert'); test('boom', () => assert.equal(1, 2));\n");
    fs.writeFileSync(slow, "const { test } = require('node:test'); test('slow', async () => { await new Promise((r) => setTimeout(r, 15000)); });\n");

    const r = spawnSync(
      process.execPath,
      [RUN_TESTS, '--concurrency', '1', '--timeout', '20000', '--file-timeout', '20000', '--deadline-ms', '1500', '--heartbeat', '0', bad, slow],
      { cwd: dir, encoding: 'utf8', timeout: 15000 },
    );
    const out = `${r.stdout}\n${r.stderr}`;
    assert.equal(r.status, 1, out);
    assert.match(out, /SWEEP FAILED: 1\/2 finished, 1 not checked \(0 passed, 1 failed, 1 timed out, deadline 1500ms\)/);
    assert.doesNotMatch(out, /SUITE: PASSED/);
  });

  it('run-tests.js --timings-in + --shard partitions and runs real shards end-to-end', () => {
    const dir = makeTempDir('gt-f278-timings-in-');
    const ok = "const { test } = require('node:test'); test('ok', () => {});\n";
    for (const f of ['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js']) fs.writeFileSync(path.join(dir, f), ok);
    const timingsFile = path.join(dir, 'timings.json');
    fs.writeFileSync(timingsFile, JSON.stringify([
      { file: 'a.test.js', ms: 5000 },
      { file: 'b.test.js', ms: 4500 },
      { file: 'c.test.js', ms: 1000 },
      { file: 'd.test.js', ms: 500 },
    ]));

    for (const shard of ['1/2', '2/2']) {
      const r = spawnSync(
        process.execPath,
        [RUN_TESTS, '--timeout', '5000', '--heartbeat', '0', '--timings-in', timingsFile, '--shard', shard, '*.test.js'],
        { cwd: dir, encoding: 'utf8', timeout: 20000 },
      );
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /^# files 2$/m);
      assert.match(r.stdout, /SUITE: PASSED/);
    }
  });

  it('.claude/scripts/sweep.sh surfaces SWEEP PARTIAL_NOT_CHECKED per-file counts on stderr (exit 2)', () => {
    const dir = makeTempDir('gt-f278-sweep-sh-');
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, '.claude', 'scripts'), { recursive: true });
    for (const f of ['sweep.sh', 'sweep-verdict.sh', 'sweep-build.sh']) {
      fs.copyFileSync(path.join(SWEEP_SCRIPTS, f), path.join(repo, '.claude', 'scripts', f));
    }
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.mkdirSync(path.join(dir, 'tmp'));
    const stubNode = [
      '#!/usr/bin/env bash',
      'if [ "$1" = "scripts/run-tests.js" ]; then',
      '  echo "SWEEP PARTIAL_NOT_CHECKED: 7/10 finished, 3 not checked (7 passed, 0 failed, 1 timed out, deadline 780000ms)"',
      '  echo "Reason: Sweep incomplete after 780000ms deadline: 7/10 finished, 3 not checked (1 timed out, 2 not run)."',
      '  exit 2',
      'fi',
      'exit 0',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'bin', 'node'), stubNode);
    fs.chmodSync(path.join(dir, 'bin', 'node'), 0o755);
    spawnSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'changed.txt'), 'dirty\n');

    const r = spawnSync('bash', [path.join(repo, '.claude', 'scripts', 'sweep.sh')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, SWEEP_TMP_DIR: path.join(dir, 'tmp') },
    });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /Tests NOT CHECKED: the suite stopped before finishing all files/);
    assert.match(r.stderr, /SWEEP PARTIAL_NOT_CHECKED: 7\/10 finished, 3 not checked/);
    assert.doesNotMatch(r.stderr, /Tests failing/);
  });

  it('standalone copy of scripts/run-tests.js without scripts/lib/ runs cleanly (lazy-load guard)', () => {
    const dir = makeTempDir('gt-f278-standalone-');
    const standalone = path.join(dir, 'run-tests.js');
    const okTest = path.join(dir, 'ok.test.js');
    fs.copyFileSync(RUN_TESTS, standalone);
    fs.writeFileSync(okTest, "const { test } = require('node:test'); test('standalone ok', () => {});\n");
    const r = spawnSync(process.execPath, [standalone, '--timeout', '5000', '--heartbeat', '0', okTest], {
      cwd: dir, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /SUITE: PASSED/);
  });
});
