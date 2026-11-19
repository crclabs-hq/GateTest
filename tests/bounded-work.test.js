'use strict';

// Control pair for tests/helpers/bounded-work.js (Doctrine 3): the helper must
// pass real linear work, fail planted quadratic work, and give the same verdicts
// on a busy machine and under the merge gate's environment. The busy-machine and environment cases are in
// tests/bounded-work-load.test.js, the injected-theft cases in tests/bounded-work-injection.test.js: three
// files so each stays well inside the runner's 60 s per-file limit at 4x core load.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear, measureGrowth } = require('./helpers/bounded-work');
const { linear, quadratic, regexQuadratic, sneaky, SIZES, FAST } = require('./helpers/bounded-work-fixtures');

describe('bounded-work: growth, not the wall clock', () => {
  it('passes linear work', async () => {
    const m = await assertNotSuperlinear(assert, 'linear', linear, { sizes: SIZES, ...FAST });
    assert.ok(m.ratio < m.limit);
  });

  it('CONTROL: fails planted quadratic work', async () => {
    await assert.rejects(
      assertNotSuperlinear(assert, 'quadratic', quadratic, { sizes: [300, 2400], ...FAST }),
      /super-linear growth/,
    );
  });

  it('CONTROL: fails linear work hiding a tiny-constant quadratic (n^2/20 here, n^2/40 in the PR 7760 plant), which a fixed-size two-point ratio passes', async () => {
    // The hiding is shown on the plant's own step counts (same loop bounds as the fixtures' sneaky), not on a
    // timed two-point ratio: a loaded runner's noise can push a timed fixed ratio over the limit (CI run 2269).
    const sneakyCount = (n) => { const m = n * 4; let steps = n * 2 * 400; for (let i = 0; i < m; i += 1) for (let j = 0; j < m / 20; j += 1) steps += 1; return steps; };
    const fixed = await measureGrowth(null, { sizes: [100, 800], count: sneakyCount });
    assert.ok(!fixed.superlinear, `without the climb the plant hides (x${fixed.ratio.toFixed(1)} < x${fixed.limit.toFixed(1)}): this is what the control proves is fixed`);
    await assert.rejects(assertNotSuperlinear(assert, 'sneaky', sneaky, { sizes: [100, 800], ...FAST, targetMs: 30 }), /super-linear growth/);
  });

  it('CONTROL: fails a quadratic regex scan (the shape of the O(n^2) context check)', async () => {
    await assert.rejects(assertNotSuperlinear(assert, 'regex', regexQuadratic, { sizes: [150, 1200], ...FAST, maxEscalation: 1 }), /super-linear growth/);
  });

  it('CONTROL: a climb starved of budget judges the base window: a linear run passes and records that it stopped early', async () => {
    const m = await assertNotSuperlinear(assert, 'starved linear', linear, { sizes: [100, 800], targetMs: 1e9, budgetMs: 0, runs: 2 });
    assert.strictEqual(m.stoppedEarly, true);
    assert.strictEqual(m.factor, 1);
  });

  it('CONTROL: a starved budget still fails a quadratic at the window it reached', async () => {
    await assert.rejects(
      assertNotSuperlinear(assert, 'starved quadratic', quadratic, { sizes: [300, 2400], targetMs: 1e9, budgetMs: 0, runs: 2 }),
      /super-linear growth/,
    );
  });

  it('rejects a call that cannot be judged (sizes too close)', async () => {
    await assert.rejects(assertNotSuperlinear(assert, 'x', linear, { sizes: [10, 15], ...FAST }), /sizes/);
  });

});

// ---------------------------------------------------------------------------------------------------
// Count mode: assert on deterministic step counts. Nothing can disturb a count, so these cases carry no
// load tolerance at all. The work is a real instrumented scan, not a formula, so a counter that stopped
// counting would be seen (the quadratic one must exceed the limit on its own steps).
// ---------------------------------------------------------------------------------------------------
const stepsLinear = (n) => { let steps = 0; for (let i = 0; i < n * 3; i += 1) steps += 1; return steps + 7; };
const stepsQuadratic = (n) => { let steps = 0; for (let i = 0; i < n; i += 1) for (let j = 0; j < n; j += 1) steps += 1; return steps; };

describe('bounded-work: count mode', () => {
  it('passes a linear step count, and never runs makeWork', async () => {
    let built = 0;
    const m = await assertNotSuperlinear(assert, 'linear steps', () => { built += 1; return () => {}; }, { sizes: [100, 800], count: stepsLinear });
    assert.strictEqual(m.mode, 'count');
    assert.strictEqual(built, 0, 'count mode does not time anything');
    assert.ok(m.ratio < m.limit, `x${m.ratio} against the limit x${m.limit}`);
    assert.strictEqual(m.tSmall, 307);
  });

  it('CONTROL: fails a quadratic step count, with the counts in the message', async () => {
    await assert.rejects(
      assertNotSuperlinear(assert, 'quadratic steps', null, { sizes: [100, 800], count: stepsQuadratic }),
      /10000 steps at 100 -> 640000 steps at 800 .*super-linear growth/,
    );
  });

  it('CONTROL: fails a tiny-constant quadratic that hides inside linear steps at the base window (n^2/400 over 3n)', async () => {
    const sneakySteps = (n) => stepsLinear(n) + Math.floor((n * n) / 400);
    assert.ok(sneakySteps(800) / sneakySteps(100) < 8 ** 1.5, 'hidden at this window: the plant only shows higher up');
    await assert.rejects(assertNotSuperlinear(assert, 'sneaky steps', null, { sizes: [4000, 32000], count: sneakySteps }), /super-linear growth/);
  });

  it('takes a promise-returning counter, and is not checked (never a pass) when the count is not a positive number', async () => {
    await assertNotSuperlinear(assert, 'async steps', null, { sizes: [100, 800], count: async (n) => stepsLinear(n) });
    await assert.rejects(assertNotSuperlinear(assert, 'zero', null, { sizes: [100, 800], count: () => 0 }), /not checked/);
    await assert.rejects(assertNotSuperlinear(assert, 'nan', null, { sizes: [100, 800], count: () => undefined }), /not checked/);
  });

  it('needs either makeWork or count', async () => {
    await assert.rejects(assertNotSuperlinear(assert, 'neither', null, { sizes: [100, 800] }), /makeWork/);
  });
});
