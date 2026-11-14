'use strict';

// Control pair for tests/helpers/bounded-work.js, part three: the verdicts hold while this process is busy,
// under a burst of CPU theft, and under the merge gate's environment variables.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const { linear, quadratic, SIZES, FAST, stretch, burst } = require('./helpers/bounded-work-fixtures');

describe('bounded-work: verdicts under load and in CI', () => {
  it('the verdict is the same while this process is busy (a loaded runner stretches both sizes by the same factor)', async () => {
    const slowed = (make) => (n) => stretch(make(n), 4);
    await assertNotSuperlinear(assert, 'linear under noise', slowed(linear), { sizes: SIZES, ...FAST });
    await assert.rejects(
      assertNotSuperlinear(assert, 'quadratic under noise', slowed(quadratic), { sizes: [200, 1600], ...FAST }),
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
