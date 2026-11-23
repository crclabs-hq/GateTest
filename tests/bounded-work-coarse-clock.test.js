'use strict';

// Control pair for tests/helpers/bounded-work.js, part five: a work cheaper than the CPU clock's tick is
// still timed. On a Linux runner the thread CPU clock advances in scheduler ticks of a few ms, and
// calibrate() used to stop at 4096 reps whether or not a batch had reached MIN_BATCH_MS. Work costing
// 0.0006 ms a call (the kotlin TODO proof reads 500 chars before the TODO, whatever the line's length)
// then ran 2.6 ms batches that read 0, and the helper failed it as "too fast to time" (merge gate run
// 2341, precision-batch5-adversarial-timing "kotlin TODO line"). The clock seam stands in for that runner:
// cpuClock rounded down to a 12 ms tick.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { measureGrowth, cpuClock } = require('./helpers/bounded-work');
const { isUnsupportedFeatureTodo } = require('../src/core/language-idioms');

const TICK_MS = 12; // coarser than a real 4 ms or 10 ms tick, so the old 4096-rep batch (about 2.6 ms) reads 0; under the probe's 25 ms
const tickClock = () => Math.floor(cpuClock() / TICK_MS) * TICK_MS;
const SIZE = 600 * 1024;

// The real case from run 2341: fixed-cost by design, so the honest answer is a ratio near 1.
const kotlinWork = (size) => {
  const line = `${'internal '.repeat(size / 9)}actual fun f(): Int = TODO("only available for JVM")`;
  const m = /\bTODO\s*\([^)]*\)/.exec(line);
  return () => isUnsupportedFeatureTodo(line, [line], 0, m, line, 'm/web/src/a/S.kt', null);
};

describe('bounded-work: a work cheaper than one clock tick', () => {
  it('is timed on a 12 ms tick clock, not reported "too fast to time" (the kotlin TODO proof)', async () => {
    const m = await measureGrowth(kotlinWork, { sizes: [SIZE / 8, SIZE], maxEscalation: 4, clock: tickClock, maxRounds: 4 });
    assert.strictEqual(m.notChecked, false, `not checked: tSmall ${m.tSmall} ms, tLarge ${m.tLarge} ms`);
    assert.ok(m.tSmall > 0 && m.tLarge > 0, `both windows read a cost: ${m.tSmall} / ${m.tLarge} ms`);
    assert.strictEqual(m.superlinear, false, `ratio ${m.ratio.toFixed(2)} for a fixed-cost proof`);
  });

  it('CONTROL: a quadratic work is still caught on the same coarse clock', async () => {
    const quadratic = (size) => {
      const n = Math.round(size / 1024);
      return () => { let s = 0; for (let i = 0; i < n; i += 1) for (let j = 0; j < n; j += 1) s += (i ^ j) & 1; return s; };
    };
    const m = await measureGrowth(quadratic, { sizes: [32 * 1024, 256 * 1024], maxEscalation: 2, clock: tickClock, maxRounds: 4, minRounds: 1, runs: 2, samplingBudgetMs: 50 });
    assert.strictEqual(m.notChecked, false);
    assert.strictEqual(m.superlinear, true, `ratio ${m.ratio.toFixed(1)} for x${m.k} input should be over x${m.limit.toFixed(1)}`);
  });
});

describe('bounded-work: a work that gets cheaper after calibration (the JIT warms up)', () => {
  // A virtual clock, so the result does not depend on this machine: each call advances it by the work's cost, and
  // it reads in 12 ms ticks. The work costs 10 us a call for its first 2500 calls (calibration ends inside that),
  // then 1 us: a batch sized on the cold cost spans under one tick afterwards, which the previous helper read as 0.
  const virtual = (costMs) => {
    let now = 0;
    let calls = 0;
    const makeWork = (size) => () => { calls += 1; now += costMs(size, calls); };
    return { makeWork, clock: () => Math.floor(now / TICK_MS) * TICK_MS };
  };
  const linearWarming = (size, calls) => (size / 1000) * (calls < 2500 ? 0.01 : 0.001);

  it('is re-sized and timed, never read as 0 (a 0 on the large size would pass anything)', async () => {
    const v = virtual(linearWarming);
    const m = await measureGrowth(v.makeWork, { sizes: [1000, 8000], maxEscalation: 1, clock: v.clock, maxRounds: 4 });
    assert.strictEqual(m.notChecked, false, `not checked: ${m.tSmall} / ${m.tLarge} ms`);
    assert.ok(m.tSmall > 0 && m.tLarge > 0, `both windows read a cost: ${m.tSmall} / ${m.tLarge}`);
    assert.strictEqual(m.superlinear, false, `ratio ${m.ratio.toFixed(2)} for linear work`);
  });

  it('CONTROL: work no batch can lift off a clock that never moves is NOT CHECKED, not a pass', async () => {
    const m = await measureGrowth(() => () => 1, { sizes: [1000, 8000], maxEscalation: 1, clock: () => 0, maxRounds: 2, maxReps: 256 });
    assert.strictEqual(m.notChecked, true);
  });

  it('CONTROL: quadratic work on the same warming, coarse clock is still caught', async () => {
    const v = virtual((size, calls) => (size / 1000) ** 2 * (calls < 2500 ? 0.01 : 0.001));
    const m = await measureGrowth(v.makeWork, { sizes: [1000, 8000], maxEscalation: 1, clock: v.clock, maxRounds: 4 });
    assert.strictEqual(m.notChecked, false);
    assert.strictEqual(m.superlinear, true, `ratio ${m.ratio.toFixed(1)} should be over x${m.limit.toFixed(1)}`);
  });
});
