'use strict';

/**
 * Machine-independent complexity checks for tests (Doctrine 8, 14).
 *
 * An absolute millisecond bound ("this took under 2 s") tests the runner's
 * load, not the code: PR 7751's merge gate failed on one (took 6473 ms on a
 * runner with load 19). A complexity bug (catastrophic backtracking, O(n^2))
 * is a statement about how time GROWS with input, which does not depend on how
 * fast the machine is. So we time the same work at a small and a large input
 * and compare the two: both numbers are slowed by the same busy neighbour.
 *
 * `assertNotSuperlinear(label, makeWork, { sizes: [small, large] })`
 *   makeWork(size) builds the input OUTSIDE the clock and returns a thunk that
 *   does only the measured work (it may return a promise).
 *   Each size is timed in batches long enough to read the clock reliably
 *   (MIN_BATCH_MS, repeating the thunk when one call is shorter) after a
 *   warm-up, `runs` times, and the FASTEST per-call time is kept (the minimum is
 *   the run the machine disturbed least). The check asserts
 *       perCall(large) / perCall(small)  <  k ^ 1.5      where k = large / small
 *   Linear work gives a ratio near k; quadratic gives k^2; the threshold k^1.5
 *   sits between them (k = 8: linear ~8, quadratic ~64, limit ~22.6).
 *
 * A work that never returns is caught by the runner's per-file timeout; that
 * is the right owner for "hang", not a number in the test.
 */

const { performance } = require('node:perf_hooks');

const MIN_BATCH_MS = 5;
const MAX_REPS = 4096;
const DEFAULT_RUNS = 5;

async function batchMs(thunk, reps) {
  const t0 = performance.now();
  for (let i = 0; i < reps; i += 1) await thunk();
  return performance.now() - t0;
}

/** Fastest per-call milliseconds of `thunk`, batching calls that are too short to time. */
async function fastestMs(thunk, runs) {
  await thunk(); // warm-up: JIT, regex compilation, lazy requires
  let reps = 1;
  while (reps < MAX_REPS && (await batchMs(thunk, reps)) < MIN_BATCH_MS) reps *= 4;
  let best = Infinity;
  for (let i = 0; i < runs; i += 1) best = Math.min(best, (await batchMs(thunk, reps)) / reps);
  return best;
}

/** Time `makeWork(size)` at two sizes; return the numbers the verdict rests on. */
async function measureGrowth(makeWork, { sizes, runs = DEFAULT_RUNS }) {
  const [small, large] = sizes;
  const tSmall = await fastestMs(makeWork(small), runs);
  const tLarge = await fastestMs(makeWork(large), runs);
  const k = large / small;
  const limit = k ** 1.5;
  const ratio = tLarge / tSmall;
  return { tSmall, tLarge, k, limit, ratio, superlinear: ratio >= limit };
}

/** Assert the work grows no faster than ~linearly between the two sizes. */
async function assertNotSuperlinear(assert, label, makeWork, opts) {
  if (!opts || !Array.isArray(opts.sizes) || opts.sizes.length !== 2 || !(opts.sizes[1] > opts.sizes[0] * 2)) {
    throw new TypeError('assertNotSuperlinear needs sizes: [small, large] with large more than twice small');
  }
  const m = await measureGrowth(makeWork, opts);
  assert.ok(
    !m.superlinear,
    `${label}: ${m.tSmall.toFixed(1)} ms at ${opts.sizes[0]} -> ${m.tLarge.toFixed(1)} ms at ${opts.sizes[1]} ` +
    `(x${m.k} input, x${m.ratio.toFixed(1)} time; linear is ~x${m.k}, the limit x${m.limit.toFixed(1)}): super-linear growth`,
  );
  return m;
}

module.exports = { assertNotSuperlinear, measureGrowth };
