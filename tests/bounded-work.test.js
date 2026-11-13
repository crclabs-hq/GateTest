'use strict';

// Control pair for tests/helpers/bounded-work.js (Doctrine 3): the helper must
// pass real linear work, fail planted quadratic work, and give the same verdicts
// on a busy machine and under the merge gate's environment.

const { describe, it } = require('node:test');
const { performance } = require('node:perf_hooks');
const assert = require('node:assert');
const { assertNotSuperlinear, measureGrowth } = require('./helpers/bounded-work');

const linear = (n) => () => { let s = 0; for (let i = 0; i < n * 400; i += 1) s += i % 7; return s; };
const quadratic = (n) => () => { let s = 0; const m = n * 4; for (let i = 0; i < m; i += 1) for (let j = 0; j < m; j += 1) s += (i ^ j) & 1; return s; };
// The shape of the KI #40 bug: `\s*x` retried from every start over a run of spaces.
const regexQuadratic = (n) => {
  const text = ' '.repeat(n * 8) + 'y';
  return () => /\s*x/.test(text);
};
// The reviewer's plant (PR 7760): real linear work plus a quadratic with a tiny constant, ~n^2/40
// on top. At the callers' sizes the quadratic term is a few percent of the linear work, so the
// plain two-point ratio stays near k; only the size escalation exposes it.
const sneaky = (n) => {
  const m = n * 4; const lin = linear(n * 2); let sink = 0;
  return () => { lin(); for (let i = 0; i < m; i += 1) for (let j = 0; j < m / 20; j += 1) sink = (sink + (i ^ j)) | 0; return sink; };
};
const SIZES = [500, 4000];
// This file's own cases climb to a small CPU target with few runs: the control pair needs the shape of
// the verdict, not the callers' precision, and the whole file must stay a few seconds under load.
const FAST = { targetMs: 10, runs: 3 };

// A busy neighbour takes a share of the CPU, so it stretches every run by about the same factor.
const stretch = (fn, factor) => () => { const t0 = process.hrtime.bigint(); const out = fn(); const ns = Number(process.hrtime.bigint() - t0); const end = process.hrtime.bigint() + BigInt(Math.round(ns * (factor - 1))); while (process.hrtime.bigint() < end); return out; };

// A burst of CPU theft (the merge gate's shared runner, run 1432): every call made while the burst lasts is
// stretched, whichever size it is. The burst opens at the first call to the SMALL size, so a helper that times
// the small size in one contiguous block (after the large) takes the whole burst on the base of the ratio and
// judges planted quadratic work as linear; one that alternates the sizes hits both and keeps a clean sample.
const burst = (make, small, ms, factor) => {
  let opens = null;
  return (n) => {
    const fn = make(n);
    return () => {
      if (opens === null && n === small) opens = performance.now() + ms;
      if (opens === null || performance.now() >= opens) return fn();
      return stretch(fn, factor)();
    };
  };
};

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
    const fixed = await measureGrowth(sneaky, { sizes: [100, 800], maxEscalation: 1, ...FAST });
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

  it('the verdict is the same while this process is busy (a loaded runner stretches both sizes by the same factor)', async () => {
    const slowed = (make) => (n) => stretch(make(n), 4);
    await assertNotSuperlinear(assert, 'linear under noise', slowed(linear), { sizes: SIZES, ...FAST });
    await assert.rejects(
      assertNotSuperlinear(assert, 'quadratic under noise', slowed(quadratic), { sizes: [300, 2400], ...FAST }),
      /super-linear growth/,
    );
  });

  it('CONTROL: a burst of CPU theft that lands on the small size alone does not hide planted quadratic work, and does not fail linear work', async () => {
    await assert.rejects(
      assertNotSuperlinear(assert, 'quadratic under a burst', burst(quadratic, 300, 150, 8), { sizes: [300, 2400], ...FAST }),
      /super-linear growth/,
    );
    await assertNotSuperlinear(assert, 'linear under a burst', burst(linear, 500, 150, 8), { sizes: SIZES, ...FAST });
  });

  it('does not read the Actions environment: same verdicts with GITHUB_ACTIONS=true', async () => {
    const saved = { ...process.env };
    process.env.GITHUB_ACTIONS = 'true'; process.env.CI = 'true'; process.env.GITHUB_REPOSITORY = 'crclabs-hq/GateTest';
    try {
      await assertNotSuperlinear(assert, 'linear in CI', linear, { sizes: SIZES, ...FAST });
      await assert.rejects(assertNotSuperlinear(assert, 'quadratic in CI', quadratic, { sizes: [300, 2400], ...FAST }), /super-linear/);
    } finally {
      for (const k of ['GITHUB_ACTIONS', 'CI', 'GITHUB_REPOSITORY']) { if (k in saved) process.env[k] = saved[k]; else delete process.env[k]; }
    }
  });
});
