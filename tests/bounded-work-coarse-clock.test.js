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
    const m = await measureGrowth(kotlinWork, { sizes: [SIZE / 8, SIZE], maxEscalation: 4, clock: tickClock });
    assert.strictEqual(m.notChecked, false, `not checked: tSmall ${m.tSmall} ms, tLarge ${m.tLarge} ms`);
    assert.ok(m.tSmall > 0 && m.tLarge > 0, `both windows read a cost: ${m.tSmall} / ${m.tLarge} ms`);
    assert.strictEqual(m.superlinear, false, `ratio ${m.ratio.toFixed(2)} for a fixed-cost proof`);
  });

  it('CONTROL: a quadratic work is still caught on the same coarse clock', async () => {
    const quadratic = (size) => {
      const n = Math.round(size / 1024);
      return () => { let s = 0; for (let i = 0; i < n; i += 1) for (let j = 0; j < n; j += 1) s += (i ^ j) & 1; return s; };
    };
    const m = await measureGrowth(quadratic, { sizes: [64 * 1024, 512 * 1024], maxEscalation: 2, clock: tickClock });
    assert.strictEqual(m.notChecked, false);
    assert.strictEqual(m.superlinear, true, `ratio ${m.ratio.toFixed(1)} for x${m.k} input should be over x${m.limit.toFixed(1)}`);
  });
});
