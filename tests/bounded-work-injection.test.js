'use strict';

// Control pair for tests/helpers/bounded-work.js, part two (Doctrine 3): injected one-sided theft, the
// confirm-before-failing pass, and the clock option. Split from tests/bounded-work.test.js so each file
// stays far inside the runner's 60 s per-file limit (the combined file took 17-20 s idle and 50-73 s at
// 2-4x core load, review 2026-11-14); the CPU clock makes the work load-independent, the split bounds it.

const { describe, it } = require('node:test');
const { performance } = require('node:perf_hooks');
const assert = require('node:assert');
const { assertNotSuperlinear } = require('./helpers/bounded-work');

// ---------------------------------------------------------------------------------------------------
// One-sided load. The merge gate's failure (2026-11-14, six PRs): the small size came in clean while every
// large-size sample was stolen from. `disturb(which, index)` burns extra CPU inside chosen samples of ONE size:
// 3 of every 4 samples of that size are stretched x8 here, the 4th is clean.
// ---------------------------------------------------------------------------------------------------
const heavyLinear = (n) => () => { let s = 0; for (let i = 0; i < n * 1500; i += 1) s += i % 7; return s; };
const heavyQuadratic = (n) => () => { let s = 0; const m = n * 3; for (let i = 0; i < m; i += 1) for (let j = 0; j < m; j += 1) s += (i ^ j) & 1; return s; };
const theftOn = (size) => (which, index) => (which === size && index % 4 !== 3 ? 8 : 1);
const HEAVY = { sizes: [300, 2400], runs: 3, targetMs: 5, maxEscalation: 1, samplingBudgetMs: 80, maxRounds: 10 };

describe('bounded-work: theft that hits only one size', () => {
  for (const size of ['large', 'small']) {
    it(`linear work stays linear when 3 of 4 ${size}-size samples are stolen from`, async () => {
      const m = await assertNotSuperlinear(assert, `linear, ${size} stolen`, heavyLinear, { ...HEAVY, disturb: theftOn(size) });
      assert.ok(m.rounds >= 2, 'it kept sampling until the clean sample showed');
    });

    it(`CONTROL: planted quadratic work still fails when 3 of 4 ${size}-size samples are stolen from`, async () => {
      await assert.rejects(
        assertNotSuperlinear(assert, `quadratic, ${size} stolen`, heavyQuadratic, { ...HEAVY, sizes: [100, 800], disturb: theftOn(size) }),
        /super-linear growth/,
      );
    });
  }

  it('CONTROL: the injected theft is real: with every sample of the large size stolen from, linear work is judged super-linear (so the cases above prove the clean sample is found, not that the seam is inert)', async () => {
    await assert.rejects(
      assertNotSuperlinear(assert, 'linear, every large sample stolen', heavyLinear, { ...HEAVY, disturb: (which) => (which === 'large' ? 6 : 1) }),
      /super-linear growth/,
    );
  });

  it('the clock is CPU time: time spent waiting (not computing) on the large size is not counted', async () => {
    const waits = (make) => (n) => { const fn = make(n); return n >= 2400 ? () => { const r = fn(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15); return r; } : fn; };
    await assertNotSuperlinear(assert, 'linear with 15 ms waits at the large size', waits(heavyLinear), HEAVY);
  });
});

describe('bounded-work: confirming a miss, and the clock option', () => {
  it('a first-pass miss caused by theft is confirmed by re-sampling before it fails: linear work whose first 6 large samples are stolen from passes (it would fail with no retry)', async () => {
    // Phase one samples 6 large batches (3 rounds of 2) and every one is stolen from, so its minimum says
    // "super-linear" (x8 stolen against an x8 limit-busting ratio). Only the confirm phase reaches the clean
    // samples that follow. Mutation-checked: with the confirm refine removed this case fails.
    const m = await assertNotSuperlinear(assert, 'linear, first 6 large samples stolen', heavyLinear, { ...HEAVY, maxRounds: 20, samplingBudgetMs: 200, disturb: (which, i) => (which === 'large' && i < 6 ? 8 : 1) });
    assert.ok(m.rounds > 2, `the confirm phase ran (${m.rounds} rounds)`);
    assert.ok(!m.superlinear);
  });

  // Work that WAITS, quadratically (a timer, a socket, a child process): the wall clock sees it, the default
  // CPU clock cannot (documented in the helper's header). Atomics.wait sleeps without computing.
  const sleeps = (n) => { const cell = new Int32Array(new SharedArrayBuffer(4)); const ms = (n * n) / 100; return () => { Atomics.wait(cell, 0, 0, ms); }; };
  const WAITING = { sizes: [10, 80], runs: 3, targetMs: 1, maxEscalation: 1, samplingBudgetMs: 60, maxRounds: 4 };

  it('CONTROL: quadratic WAITING fails with the wall clock option', async () => {
    await assert.rejects(assertNotSuperlinear(assert, 'quadratic waits, wall clock', sleeps, { ...WAITING, clock: () => performance.now() }), /super-linear growth/);
  });
});

// ---------------------------------------------------------------------------------------------------
// Deterministic controls: a VIRTUAL clock. The work advances it by a fixed cost per call (times the
// stretch `disturb` last chose), so no real timing enters the verdict: the same samples give the same
// answer on an idle laptop and on a loaded shared runner (merge gate 2026-11-17, 08:40Z: the real-timed
// version of the near-miss control passed the planted quadratic once, because the single clean small
// sample the confirm phase reached was itself inflated by real contention).
// `disturb` returns 1 (no real busy-wait: that would not move a virtual clock) and records the stretch.
// ---------------------------------------------------------------------------------------------------
function virtual(costOf) {
  let now = 0;
  let stretch = 1;
  return {
    clock: () => now,
    makeWork: (n) => () => { now += costOf(n) * stretch; },
    disturbWith: (fn) => (which, i) => { stretch = fn(which, i); return 1; },
  };
}
const VIRTUAL = { sizes: [100, 800], runs: 3, targetMs: 1, maxEscalation: 1, samplingBudgetMs: 80, maxRounds: 10 };
const quadCost = (n) => (n * n) / 2000; // 5 ms at 100, 320 ms at 800: x64 for x8 input
const linCost = (n) => n / 20; // x8 for x8 input

describe('bounded-work: virtual-clock controls (no real timing)', () => {
  const nearMiss = (which, i) => (which !== 'small' ? 1 : i % 4 !== 3 ? 8 : i === 3 ? 3.5 : 1);

  it('CONTROL: planted quadratic work is rejected when the only early clean small sample is stolen from x3.5 (a x18 near miss is confirmed, not passed)', async () => {
    const v = virtual(quadCost);
    await assert.rejects(
      assertNotSuperlinear(assert, 'quadratic, small inflated, virtual', v.makeWork, { ...VIRTUAL, clock: v.clock, disturb: v.disturbWith(nearMiss) }),
      /super-linear growth/,
    );
  });

  it('CONTROL: the near-miss band is real: with the small size stolen from x3.5 on EVERY sample the quadratic ratio sits under the limit, so only the clean sample the confirm phase reaches can reject it', async () => {
    const v = virtual(quadCost);
    const m = await assertNotSuperlinear(assert, 'quadratic, every small sample x3.5, virtual', v.makeWork, { ...VIRTUAL, clock: v.clock, disturb: v.disturbWith((which) => (which === 'small' ? 3.5 : 1)) });
    assert.ok(m.ratio > 17 && m.ratio < 19 && !m.superlinear, `ratio ${m.ratio.toFixed(1)} is the x64 / 3.5 near miss`);
  });

  it('linear work passes on the virtual clock, undisturbed and with 3 of 4 small samples stolen from', async () => {
    for (const fn of [() => 1, theftOn('small')]) {
      const v = virtual(linCost);
      const m = await assertNotSuperlinear(assert, 'linear, virtual', v.makeWork, { ...VIRTUAL, clock: v.clock, disturb: v.disturbWith(fn) });
      assert.ok(Math.abs(m.ratio - 8) < 0.01, `ratio ${m.ratio} is the linear x8`);
    }
  });

  it('CONTROL: undisturbed planted quadratic work is rejected on the virtual clock', async () => {
    const v = virtual(quadCost);
    await assert.rejects(
      assertNotSuperlinear(assert, 'quadratic, virtual', v.makeWork, { ...VIRTUAL, clock: v.clock, disturb: v.disturbWith(() => 1) }),
      /super-linear growth/,
    );
  });
});
