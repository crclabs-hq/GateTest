'use strict';

// Control pair for tests/helpers/bounded-work.js (Doctrine 3): the helper must
// pass real linear work, fail planted quadratic work, and give the same verdicts
// on a busy machine and under the merge gate's environment.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear, measureGrowth } = require('./helpers/bounded-work');

const linear = (n) => () => { let s = 0; for (let i = 0; i < n * 400; i += 1) s += i % 7; return s; };
const quadratic = (n) => () => { let s = 0; const m = n * 4; for (let i = 0; i < m; i += 1) for (let j = 0; j < m; j += 1) s += (i ^ j) & 1; return s; };
// The shape of the KI #40 bug: `\s*x` retried from every start over a run of spaces.
const regexQuadratic = (n) => {
  const text = ' '.repeat(n * 8) + 'y';
  return () => /\s*x/.test(text);
};
const SIZES = [500, 4000];

// A busy neighbour takes a share of the CPU, so it stretches every run by about the same factor.
const stretch = (fn, factor) => () => { const t0 = process.hrtime.bigint(); const out = fn(); const ns = Number(process.hrtime.bigint() - t0); const end = process.hrtime.bigint() + BigInt(Math.round(ns * (factor - 1))); while (process.hrtime.bigint() < end); return out; };

describe('bounded-work: growth, not the wall clock', () => {
  it('passes linear work', async () => {
    const m = await assertNotSuperlinear(assert, 'linear', linear, { sizes: SIZES });
    assert.ok(m.ratio < m.limit);
  });

  it('CONTROL: fails planted quadratic work', async () => {
    await assert.rejects(
      assertNotSuperlinear(assert, 'quadratic', quadratic, { sizes: [300, 2400] }),
      /super-linear growth/,
    );
  });

  it('CONTROL: fails a quadratic regex scan (the shape of the O(n^2) context check)', async () => {
    await assert.rejects(assertNotSuperlinear(assert, 'regex', regexQuadratic, { sizes: [500, 4000] }), /super-linear growth/);
  });

  it('rejects a call that cannot be judged (sizes too close)', async () => {
    await assert.rejects(assertNotSuperlinear(assert, 'x', linear, { sizes: [10, 15] }), /sizes/);
  });

  it('the verdict is the same while this process is busy (a loaded runner stretches both sizes by the same factor)', async () => {
    const slowed = (make) => (n) => stretch(make(n), 4);
    await assertNotSuperlinear(assert, 'linear under noise', slowed(linear), { sizes: SIZES });
    await assert.rejects(
      assertNotSuperlinear(assert, 'quadratic under noise', slowed(quadratic), { sizes: [300, 2400] }),
      /super-linear growth/,
    );
  });

  it('does not read the Actions environment: same verdicts with GITHUB_ACTIONS=true', async () => {
    const saved = { ...process.env };
    process.env.GITHUB_ACTIONS = 'true'; process.env.CI = 'true'; process.env.GITHUB_REPOSITORY = 'crclabs-hq/GateTest';
    try {
      await assertNotSuperlinear(assert, 'linear in CI', linear, { sizes: SIZES });
      await assert.rejects(assertNotSuperlinear(assert, 'quadratic in CI', quadratic, { sizes: [300, 2400] }), /super-linear/);
    } finally {
      for (const k of ['GITHUB_ACTIONS', 'CI', 'GITHUB_REPOSITORY']) { if (k in saved) process.env[k] = saved[k]; else delete process.env[k]; }
    }
  });
});
