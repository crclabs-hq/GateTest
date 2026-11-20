const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { hostedParallelOptions } = require('../website/app/lib/cli-engine-runner');

describe('hostedParallelOptions (hosted engine runs modules in parallel)', () => {
  it('is on by default with concurrency min(4, cpus), at least 2', () => {
    assert.deepStrictEqual(hostedParallelOptions({}, 2), { parallel: true, concurrency: 2 });
    assert.deepStrictEqual(hostedParallelOptions({}, 16), { parallel: true, concurrency: 4 });
    assert.deepStrictEqual(hostedParallelOptions({}, 1), { parallel: true, concurrency: 2 });
  });
  it('GATETEST_HOSTED_PARALLEL sets the concurrency', () => {
    assert.deepStrictEqual(hostedParallelOptions({ GATETEST_HOSTED_PARALLEL: '3' }, 2), { parallel: true, concurrency: 3 });
  });
  it('GATETEST_HOSTED_PARALLEL=0|off|serial turns it off (control)', () => {
    for (const v of ['0', 'off', 'false', 'serial']) {
      assert.deepStrictEqual(hostedParallelOptions({ GATETEST_HOSTED_PARALLEL: v }, 4), { parallel: false });
    }
  });
  it('garbage falls back to the default, not to off', () => {
    assert.deepStrictEqual(hostedParallelOptions({ GATETEST_HOSTED_PARALLEL: 'lots' }, 4), { parallel: true, concurrency: 4 });
  });
});

describe('runner bounded parallel pool', () => {
  const mk = (opts) => {
    const runner = new GateTestRunner(new GateTestConfig(path.resolve(__dirname, '..')), { silent: true, ...opts });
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
