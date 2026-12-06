'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');

const {
  summarizeTestTimings,
  planBalancedTestShards,
  evaluateStepTimingBudgets,
} = require('../src/core/ci-timing-budget-report');

describe('GT-0.2 summarizeTestTimings', () => {
  it('CONTROL: all passing files at or under slowFileMs return PASSED with exact percentiles', () => {
    const records = [
      { file: 'tests/b.test.js', durationMs: 2000, passed: 6, failed: 0 },
      { file: 'tests/a.test.js', durationMs: 2000, passed: 4, failed: 0 },
      { file: 'tests/c.test.js', durationMs: 500, passed: 3, failed: 0 },
      { file: 'tests/d.test.js', durationMs: 15000, passed: 8, failed: 0 },
    ];
    const out = summarizeTestTimings(records, { topN: 3, slowFileMs: 15000 });
    assert.strictEqual(out.status, 'PASSED');
    assert.strictEqual(out.reason, null);
    assert.strictEqual(out.totalFiles, 4);
    assert.strictEqual(out.totalDurationMs, 19500);
    assert.strictEqual(out.p50Ms, 2000);
    assert.strictEqual(out.p95Ms, 15000);
    assert.deepStrictEqual(out.overThresholdFiles, []);
    assert.deepStrictEqual(out.failedFiles, []);
    assert.deepStrictEqual(
      out.slowestFiles.map((f) => f.file),
      ['tests/d.test.js', 'tests/a.test.js', 'tests/b.test.js'],
    );
  });

  it('POSITIVE: slow files over slowFileMs and failed files return BLOCKED with both lists', () => {
    const records = [
      { file: 'tests/fast.test.js', durationMs: 400, passed: 5, failed: 0 },
      { file: 'tests/slow.test.js', durationMs: 16200, passed: 2, failed: 0 },
      { file: 'tests/broken.test.js', durationMs: 1200, passed: 1, failed: 2 },
    ];
    const out = summarizeTestTimings(records, { topN: 2, slowFileMs: 15000 });
    assert.strictEqual(out.status, 'BLOCKED');
    assert.deepStrictEqual(out.overThresholdFiles.map((f) => f.file), ['tests/slow.test.js']);
    assert.deepStrictEqual(out.failedFiles.map((f) => f.file), ['tests/broken.test.js']);
    assert.strictEqual(out.slowestFiles.length, 2);
  });

  it('accepts scripts/run-tests.js --timings format ({ file, ms, status })', () => {
    const passOut = summarizeTestTimings([
      { file: 'tests/x.test.js', ms: 320, status: 'pass' },
      { file: 'tests/y.test.js', ms: 880, status: 'pass' },
    ]);
    assert.strictEqual(passOut.status, 'PASSED');
    assert.strictEqual(passOut.totalDurationMs, 1200);
    const unfinishedOut = summarizeTestTimings([
      { file: 'tests/x.test.js', ms: 320, status: 'pass' },
      { file: 'tests/hung.test.js', ms: 4000, status: 'unfinished' },
    ]);
    assert.strictEqual(unfinishedOut.status, 'BLOCKED');
    assert.deepStrictEqual(unfinishedOut.failedFiles.map((f) => f.file), ['tests/hung.test.js']);
  });

  it('NOT CHECKED on empty, malformed, or negative-duration records and bad options', () => {
    const cases = [
      summarizeTestTimings([]),
      summarizeTestTimings(null),
      summarizeTestTimings([{ file: 'tests/neg.test.js', durationMs: -1, passed: 1, failed: 0 }]),
      summarizeTestTimings([{ file: 'tests/nan.test.js', durationMs: Number.NaN, passed: 1, failed: 0 }]),
      summarizeTestTimings([{ file: '', durationMs: 100, passed: 1, failed: 0 }]),
      summarizeTestTimings([{ file: 'tests/bad.test.js', durationMs: 100, failed: -2 }]),
      summarizeTestTimings([{ file: 'tests/a.test.js', durationMs: 100, passed: 1, failed: 0 }], { topN: -1 }),
      summarizeTestTimings([{ file: 'tests/a.test.js', durationMs: 100, passed: 1, failed: 0 }], { slowFileMs: -5 }),
    ];
    for (const res of cases) {
      assert.strictEqual(res.status, 'NOT CHECKED');
      assert.strictEqual(res.totalFiles, 0);
      assert.strictEqual(res.p50Ms, null);
      assert.strictEqual(res.p95Ms, null);
      assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
    }
  });
});

describe('GT-0.2 planBalancedTestShards', () => {
  it('LPT bin-packs balanced pairs to exact makespanMs, idealMs, and imbalanceRatio = 1', () => {
    const records = [
      { file: 'tests/f1.test.js', durationMs: 1000 },
      { file: 'tests/f2.test.js', durationMs: 900 },
      { file: 'tests/f3.test.js', durationMs: 800 },
      { file: 'tests/f4.test.js', durationMs: 700 },
      { file: 'tests/f5.test.js', durationMs: 600 },
      { file: 'tests/f6.test.js', durationMs: 500 },
      { file: 'tests/f7.test.js', durationMs: 400 },
      { file: 'tests/f8.test.js', durationMs: 300 },
    ];
    const plan = planBalancedTestShards(records, { shardCount: 4 });
    assert.strictEqual(plan.status, 'PASSED');
    assert.strictEqual(plan.totalFiles, 8);
    assert.strictEqual(plan.totalDurationMs, 5200);
    assert.strictEqual(plan.idealMs, 1300);
    assert.strictEqual(plan.makespanMs, 1300);
    assert.strictEqual(plan.imbalanceRatio, 1);
    assert.deepStrictEqual(plan.shards.map((s) => s.totalDurationMs), [1300, 1300, 1300, 1300]);
  });

  it('is deterministic across input permutations and computes exact imbalanceRatio on skew', () => {
    const base = [
      { file: 'tests/heavy.test.js', durationMs: 5000 },
      { file: 'tests/med.test.js', durationMs: 1500 },
      { file: 'tests/light-a.test.js', durationMs: 700 },
      { file: 'tests/light-b.test.js', durationMs: 800 },
    ];
    const p1 = planBalancedTestShards(base, { shardCount: 2 });
    const p2 = planBalancedTestShards([base[3], base[1], base[0], base[2]], { shardCount: 2 });
    assert.deepStrictEqual(p1, p2);
    assert.strictEqual(p1.makespanMs, 5000);
    assert.strictEqual(p1.idealMs, 4000);
    assert.strictEqual(p1.imbalanceRatio, 5000 / 4000);
  });

  it('applies defaultDurationMs to unmeasured files and fails closed on invalid inputs', () => {
    const plan = planBalancedTestShards(
      [{ file: 'tests/measured.test.js', durationMs: 1000 }, { file: 'tests/new-a.test.js' }, 'tests/new-b.test.js'],
      { shardCount: 2, defaultDurationMs: 500 },
    );
    assert.strictEqual(plan.status, 'PASSED');
    assert.strictEqual(plan.makespanMs, 1000);
    assert.strictEqual(plan.imbalanceRatio, 1);
    assert.strictEqual(plan.shards.reduce((acc, s) => acc + s.estimatedCount, 0), 2);
    assert.strictEqual(planBalancedTestShards([], { shardCount: 4 }).status, 'NOT CHECKED');
    assert.strictEqual(planBalancedTestShards([{ file: 'a.js', durationMs: -10 }]).status, 'NOT CHECKED');
    assert.strictEqual(planBalancedTestShards([{ file: 'a.js', durationMs: 10 }], { shardCount: 0 }).status, 'NOT CHECKED');
    assert.strictEqual(planBalancedTestShards([{ file: 'a.js', durationMs: 10 }], { defaultDurationMs: 0 }).status, 'NOT CHECKED');
  });
});

describe('GT-0.2 evaluateStepTimingBudgets', () => {
  const budgets = { lint: 30000, tsc: 45000, fastSuite: 180000, pgStores: 90000 };

  it('CONTROL: all required steps at or under budget return PASSED', () => {
    const res = evaluateStepTimingBudgets(
      { lint: 12000, tsc: 45000, fastSuite: 150000, pgStores: 60000 },
      budgets,
    );
    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.reason, null);
    assert.deepStrictEqual(res.overBudget, []);
    assert.deepStrictEqual(res.missingSteps, []);
    assert.strictEqual(res.totalObservedMs, 267000);
  });

  it('POSITIVE: over-budget steps return BLOCKED sorted by excessMs descending', () => {
    const res = evaluateStepTimingBudgets(
      { lint: 35000, tsc: 40000, fastSuite: 210000, pgStores: 80000 },
      budgets,
    );
    assert.strictEqual(res.status, 'BLOCKED');
    assert.deepStrictEqual(res.missingSteps, []);
    assert.deepStrictEqual(res.overBudget, [
      { step: 'fastSuite', observedMs: 210000, budgetMs: 180000, excessMs: 30000 },
      { step: 'lint', observedMs: 35000, budgetMs: 30000, excessMs: 5000 },
    ]);
    assert.strictEqual(res.totalObservedMs, 365000);
  });

  it('NOT CHECKED when required budget steps are missing or timings/budgets are invalid', () => {
    const missing = evaluateStepTimingBudgets({ lint: 10000, tsc: 20000 }, budgets);
    assert.strictEqual(missing.status, 'NOT CHECKED');
    assert.deepStrictEqual(missing.missingSteps, ['fastSuite', 'pgStores']);
    assert.strictEqual(missing.totalObservedMs, 30000);
    const badVal = evaluateStepTimingBudgets(
      { lint: -5, tsc: 20000, fastSuite: 100000, pgStores: 50000 },
      budgets,
    );
    assert.strictEqual(badVal.status, 'NOT CHECKED');
    assert.deepStrictEqual(badVal.invalidSteps, ['lint']);
    assert.strictEqual(evaluateStepTimingBudgets({ lint: 100 }, {}).status, 'NOT CHECKED');
    assert.strictEqual(evaluateStepTimingBudgets(null, budgets).status, 'NOT CHECKED');
  });

  it('fail-closed precedence: over-budget breach stays BLOCKED even if another step is missing', () => {
    const res = evaluateStepTimingBudgets({ lint: 45000, tsc: 20000 }, budgets);
    assert.strictEqual(res.status, 'BLOCKED');
    assert.deepStrictEqual(res.overBudget.map((o) => o.step), ['lint']);
    assert.deepStrictEqual(res.missingSteps, ['fastSuite', 'pgStores']);
  });
});
