'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');
const { planParallelCiDag, validateCiJobDag, DEFAULT_GATE_ID } = require('../src/core/ci-shard-dag-planner');

const SAMPLE_TIMINGS = [
  { file: 'tests/a-heavy.test.js', ms: 42000 },
  { file: 'tests/b-heavy.test.js', ms: 38000 },
  { file: 'tests/c-med.test.js', ms: 26000 },
  { file: 'tests/d-med.test.js', ms: 24000 },
  { file: 'tests/e-med.test.js', ms: 20000 },
  { file: 'tests/f-fast.test.js', ms: 16000 },
  { file: 'tests/g-fast.test.js', ms: 14000 },
  { file: 'tests/h-fast.test.js', ms: 10000 },
  { file: 'tests/i-tiny.test.js', ms: 6000 },
  { file: 'tests/j-tiny.test.js', ms: 4000 },
];

describe('planParallelCiDag: balanced parallel DAG and determinism', () => {
  it('builds a balanced LPT DAG with stage-1 jobs, heavy lanes, and exact metrics', () => {
    const plan = planParallelCiDag({
      testTimings: SAMPLE_TIMINGS,
      shardCount: 4,
      lintMs: 15000,
      tscMs: 18000,
      selfScanMs: 75000,
      heavyLanes: [
        { id: 'website-build', estimatedMs: 90000 },
        { id: 'website-smoke', estimatedMs: 20000, needs: ['website-build'] },
      ],
    });
    assert.equal(plan.status, 'PASSED');
    assert.equal(plan.validation.status, 'PASSED');
    assert.equal(plan.shards.length, 4);
    // Total test ms = 200,000 -> LPT packs [42,38,26,24,20,16,14,10,6,4] into [52,52,48,48]s
    assert.deepEqual(plan.shards.map((s) => s.estimatedMs), [52000, 52000, 48000, 48000]);
    assert.equal(plan.shardStats.spreadMs, 4000);
    assert.equal(plan.shardStats.imbalanceRatio, 1.04);
    const assignedFiles = plan.shards.flatMap((s) => s.files).sort();
    assert.deepEqual(assignedFiles, SAMPLE_TIMINGS.map((t) => t.file).sort());
    const gate = plan.jobs.find((j) => j.id === DEFAULT_GATE_ID);
    assert.ok(gate);
    assert.equal(gate.needs.length, 9);
    assert.equal(plan.sequentialMs, 15000 + 18000 + 75000 + 200000 + 90000 + 20000);
    assert.equal(plan.criticalPathMs, 110000);
    assert.deepEqual(plan.criticalPath, ['website-build', 'website-smoke', DEFAULT_GATE_ID]);
    assert.equal(plan.speedupRatio, Number((418000 / 110000).toFixed(3)));
    // Stage-1 concurrency: lint + typecheck + self-scan + 4 shards + website-build = 8
    assert.equal(plan.maxParallelism, 8);
  });

  it('produces byte-identical plans regardless of input timing order', () => {
    const reversed = SAMPLE_TIMINGS.slice().reverse();
    const p1 = planParallelCiDag({ testTimings: SAMPLE_TIMINGS, shardCount: 4 });
    const p2 = planParallelCiDag({ testTimings: reversed, shardCount: 4 });
    assert.deepEqual(p1, p2);
    assert.equal(p1.criticalPathMs, 75000);
    assert.deepEqual(p1.criticalPath, ['self-scan', DEFAULT_GATE_ID]);
    assert.equal(p1.maxParallelism, 7);
  });

  it('caps active shards when shardCount exceeds test file count (no empty shards)', () => {
    const plan = planParallelCiDag({
      testTimings: [{ file: 'tests/one.test.js', ms: 12000 }, { file: 'tests/two.test.js', ms: 8000 }],
      shardCount: 6,
    });
    assert.equal(plan.status, 'PASSED');
    assert.equal(plan.shards.length, 2);
    assert.ok(plan.shards.every((s) => s.files.length === 1));
  });
});

describe('planParallelCiDag: honest NOT CHECKED and BLOCKED handling', () => {
  it('returns NOT CHECKED on empty/invalid timings, invalid shardCount, or bad durations', () => {
    const invalidCases = [
      null,
      { testTimings: [] },
      { testTimings: 'not-array' },
      { testTimings: SAMPLE_TIMINGS, shardCount: 0 },
      { testTimings: SAMPLE_TIMINGS, shardCount: -3 },
      { testTimings: SAMPLE_TIMINGS, shardCount: 2.5 },
      { testTimings: [{ file: '', ms: 1000 }] },
      { testTimings: [{ file: 'tests/x.test.js', ms: -1 }] },
      { testTimings: [{ file: 'tests/x.test.js', ms: Number.NaN }] },
      { testTimings: [{ file: 'tests/dup.test.js', ms: 100 }, { file: 'tests/dup.test.js', ms: 200 }] },
      { testTimings: SAMPLE_TIMINGS, lintMs: -10 },
      { testTimings: SAMPLE_TIMINGS, heavyLanes: 'invalid' },
      { testTimings: SAMPLE_TIMINGS, heavyLanes: [{ id: '', estimatedMs: 1000 }] },
    ];
    for (const cfg of invalidCases) {
      const res = planParallelCiDag(cfg);
      assert.equal(res.status, 'NOT CHECKED');
      assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
      assert.deepEqual(res.jobs, []);
    }
  });

  it('returns BLOCKED when heavyLanes introduce duplicate IDs or dangling dependencies', () => {
    const dup = planParallelCiDag({
      testTimings: SAMPLE_TIMINGS,
      heavyLanes: [{ id: 'lint', estimatedMs: 5000 }],
    });
    assert.equal(dup.status, 'BLOCKED');
    assert.ok(dup.validation.violations.some((v) => v.code === 'DUPLICATE_JOB_ID'));

    const missing = planParallelCiDag({
      testTimings: SAMPLE_TIMINGS,
      heavyLanes: [{ id: 'deploy-preview', estimatedMs: 5000, needs: ['nonexistent'] }],
    });
    assert.equal(missing.status, 'BLOCKED');
    assert.ok(missing.validation.violations.some((v) => v.code === 'UNKNOWN_DEPENDENCY'));
  });
});

describe('validateCiJobDag: control pairs for valid and defective DAGs', () => {
  it('passes a clean diamond DAG and computes exact topoOrder and criticalPath', () => {
    const res = validateCiJobDag([
      { id: 'lint', needs: [], estimatedMs: 15000 },
      { id: 'build', needs: ['lint'], estimatedMs: 40000 },
      { id: 'test-shard-1', needs: [], estimatedMs: 30000 },
      { id: 'merge-gate', needs: ['build', 'test-shard-1'], estimatedMs: 1000 },
    ]);
    assert.equal(res.status, 'PASSED');
    assert.deepEqual(res.violations, []);
    assert.equal(res.criticalPathMs, 56000);
    assert.deepEqual(res.criticalPath, ['lint', 'build', 'merge-gate']);
    assert.ok(res.topoOrder.indexOf('lint') < res.topoOrder.indexOf('build'));
    assert.ok(res.topoOrder.indexOf('build') < res.topoOrder.indexOf('merge-gate'));
  });

  it('blocks dependency cycles including multi-node and self-loop cycles', () => {
    const cycle = validateCiJobDag([
      { id: 'a', needs: ['c'], estimatedMs: 1000 },
      { id: 'b', needs: ['a'], estimatedMs: 2000 },
      { id: 'c', needs: ['b'], estimatedMs: 3000 },
      { id: 'merge-gate', needs: ['c'], estimatedMs: 0 },
    ]);
    assert.equal(cycle.status, 'BLOCKED');
    assert.ok(cycle.violations.some((v) => v.code === 'DEPENDENCY_CYCLE'));
    assert.deepEqual(cycle.topoOrder, []);
    assert.equal(cycle.criticalPathMs, 0);

    const selfLoop = validateCiJobDag([{ id: 'self', needs: ['self'], estimatedMs: 1000 }]);
    assert.equal(selfLoop.status, 'BLOCKED');
    assert.ok(selfLoop.violations.some((v) => v.code === 'DEPENDENCY_CYCLE'));
  });

  it('blocks unknown needs references, duplicate job IDs, and orphan jobs bypassed by merge-gate', () => {
    const unknown = validateCiJobDag([
      { id: 'lint', needs: ['missing-dep'], estimatedMs: 1000 },
      { id: 'merge-gate', needs: ['lint'], estimatedMs: 0 },
    ]);
    assert.equal(unknown.status, 'BLOCKED');
    assert.ok(unknown.violations.some((v) => v.code === 'UNKNOWN_DEPENDENCY' && v.dependency === 'missing-dep'));

    const dup = validateCiJobDag([
      { id: 'lint', needs: [], estimatedMs: 1000 },
      { id: 'lint', needs: [], estimatedMs: 2000 },
      { id: 'merge-gate', needs: ['lint'], estimatedMs: 0 },
    ]);
    assert.equal(dup.status, 'BLOCKED');
    assert.ok(dup.violations.some((v) => v.code === 'DUPLICATE_JOB_ID' && v.jobId === 'lint'));

    const orphan = validateCiJobDag([
      { id: 'lint', needs: [], estimatedMs: 1000 },
      { id: 'secret-scan', needs: [], estimatedMs: 5000 },
      { id: 'merge-gate', needs: ['lint'], estimatedMs: 0 },
    ]);
    assert.equal(orphan.status, 'BLOCKED');
    assert.ok(orphan.violations.some((v) => v.code === 'ORPHAN_JOB' && v.jobId === 'secret-scan'));
  });

  it('returns NOT CHECKED on empty DAG and BLOCKED on invalid job specs', () => {
    assert.equal(validateCiJobDag([]).status, 'NOT CHECKED');
    assert.equal(validateCiJobDag(null).status, 'NOT CHECKED');
    const badSpec = validateCiJobDag([{ id: 'lint', needs: 'not-array', estimatedMs: -5 }]);
    assert.equal(badSpec.status, 'BLOCKED');
    assert.ok(badSpec.violations.some((v) => v.code === 'INVALID_JOB_SPEC'));
  });
});
