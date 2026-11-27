'use strict';
// Growth, never an absolute ceiling. A fixed CPU or wall-clock bound measures the runner (merge-train run 3579: 509 and 510 ms against
// a 500 ms ceiling on a docs-only PR), so a linear-time guard asserts the ratio of the cost at two sizes (tests/helpers/bounded-work.js:
// at 8x the input, linear is about 8x and a quadratic read about 64x, against a limit of 8^1.5) and keeps only a generous hang guard.
const { assertNotSuperlinear } = require('./bounded-work');

const HANG_GUARD_MS = 10000;

// `makeWork(n)` builds the input at size n OUTSIDE the clock and returns the thunk that does the measured work (it may return a promise).
async function assertGrowsLinearly(assert, label, makeWork, opts) {
  const m = await assertNotSuperlinear(assert, label, makeWork, opts);
  assert.ok(m.tLarge < HANG_GUARD_MS, `${label} took ${m.tLarge.toFixed(0)} ms of CPU (hang guard ${HANG_GUARD_MS} ms)`);
  return m;
}

module.exports = { assertGrowsLinearly, HANG_GUARD_MS };
