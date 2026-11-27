const { describe, it } = require('node:test');
const assert = require('node:assert');
const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { hostedParallelOptions } = require('../website/app/lib/cli-engine-runner');

describe('hostedParallelOptions (opt-in, off by default)', () => {
  it('is serial by default (control)', () => {
    assert.deepStrictEqual(hostedParallelOptions({}), { parallel: false });
    for (const v of ['', '0', 'off', 'lots']) {
      assert.deepStrictEqual(hostedParallelOptions({ GATETEST_HOSTED_PARALLEL: v }), { parallel: false });
    }
  });
  it('GATETEST_HOSTED_PARALLEL=<n> opts in with that concurrency, capped at 32', () => {
    assert.deepStrictEqual(hostedParallelOptions({ GATETEST_HOSTED_PARALLEL: '3' }), { parallel: true, concurrency: 3 });
    assert.deepStrictEqual(hostedParallelOptions({ GATETEST_HOSTED_PARALLEL: '99' }), { parallel: true, concurrency: 32 });
  });
});

// An empty project root: the pool tests register their own modules, so the run's end-of-scan summary has no need to
// walk the checkout (which, with untracked worktrees beside it, is tens of GB).
const ROOT = makeTempDir('gt-hosted-par-');

describe('runner bounded parallel pool', () => {
  const mk = (opts) => {
    const runner = new GateTestRunner(new GateTestConfig(ROOT), { silent: true, ...opts });
    return runner;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  it('never exceeds the concurrency and keeps suite order', async () => {
    const runner = mk({ parallel: true, concurrency: 2 });
    let live = 0; let peak = 0;
    const names = ['m1', 'm2', 'm3', 'm4', 'm5'];
    for (const n of names) {
      runner.register(n, { async run(r) { live++; peak = Math.max(peak, live); await sleep(n === 'm1' ? 30 : 5); live--; r.addCheck(n, true); } });
    }
    await runner.run(names);
    assert.strictEqual(peak, 2);
    assert.deepStrictEqual(runner.results.map((r) => r.module), names);
  });

  it('a budget cut under parallel lists exactly the modules that never started', async () => {
    const runner = mk({ parallel: true, concurrency: 2, budgetMs: 40 });
    const names = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'];
    const started = [];
    for (const n of names) {
      runner.register(n, { async run(r) { started.push(n); await sleep(60); r.addCheck(n, true); } });
    }
    const summary = await runner.run(names);
    const deferred = summary.budget.deferred;
    assert.deepStrictEqual(started, names.slice(0, 2));
    assert.deepStrictEqual(deferred, names.slice(2));
    assert.deepStrictEqual(runner.results.map((r) => r.module), names.slice(0, 2));
  });

  it('control: no budget, nothing deferred, all run', async () => {
    const runner = mk({ parallel: true, concurrency: 2 });
    runner.register('x', { async run(r) { r.addCheck('x', true); } });
    runner.register('y', { async run(r) { r.addCheck('y', true); } });
    const summary = await runner.run(['x', 'y']);
    assert.strictEqual(summary.modules.passed, 2);
    assert.deepStrictEqual(summary.budget && summary.budget.deferred || [], []);
  });
});
