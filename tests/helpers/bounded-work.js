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
const TARGET_MS = 100; // climb until the large run takes this long (a gauge for the climb, never asserted)
const MAX_ESCALATION = 64;
const BUDGET_MS = 3000; // CPU the whole climb may spend; past it the last window is judged and an unfinished climb is reported as not checked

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

/** CPU milliseconds one warm call of `thunk` takes (user + system); load on the machine barely moves it. */
async function cpuMs(thunk) {
  await thunk();
  const c0 = process.cpuUsage();
  await thunk();
  const d = process.cpuUsage(c0);
  return (d.user + d.system) / 1000;
}

/**
 * Time `makeWork(size)` at two sizes; return the numbers the verdict rests on.
 *
 * Size escalation (the detection-power fix): a quadratic term with a tiny constant is invisible
 * next to the linear work at small sizes (its share grows with the size), so while the large run
 * costs less than TARGET_MS of CPU the WHOLE window [small, large] is moved up the curve by doubling
 * (capped at MAX_ESCALATION) with the ratio k = large / small unchanged. A linear work stays
 * linear wherever the window sits; a planted L^2/40 term overtakes the linear one as the window
 * rises (`maxEscalation: 1` opts one caller out of the climb). Both points are always timed back to
 * back under the same load, no absolute time is asserted (targetMs only decides how far to climb),
 * and the minimum of `runs` is kept. `budgetMs` bounds the CPU the climb may spend: when it runs out
 * before the window is high enough to judge, the last window is still measured, a super-linear ratio
 * there still fails, and a clean one is reported as `notChecked` (assertNotSuperlinear fails it).
 */
async function measureGrowth(makeWork, { sizes, runs = DEFAULT_RUNS, maxEscalation = MAX_ESCALATION, targetMs = TARGET_MS, budgetMs = BUDGET_MS }) {
  const [small0, large0] = sizes;
  const k = large0 / small0;
  let factor = 1;
  // The climb is gauged in CPU time, not wall time: a loaded machine stretches the wall clock, which
  // would stop the climb sooner and leave the quadratic term smaller next to the linear one.
  const cpu0 = process.cpuUsage();
  const spentMs = () => { const d = process.cpuUsage(cpu0); return (d.user + d.system) / 1000; };
  let notChecked = false;
  while (factor < maxEscalation && (await cpuMs(makeWork(large0 * factor))) < targetMs) {
    if (spentMs() > budgetMs) { notChecked = true; break; }
    factor *= 2;
  }
  let tLarge = await fastestMs(makeWork(large0 * factor), runs);
  const used = [small0 * factor, large0 * factor];
  let tSmall = await fastestMs(makeWork(used[0]), runs);
  const limit = k ** 1.5;
  if (tLarge / tSmall >= limit) {
    // Confirm before failing: a real super-linear term shows again, one disturbed run does not. The
    // minimum over both rounds is the run the machine disturbed least, so only the failing path pays.
    tSmall = Math.min(tSmall, await fastestMs(makeWork(used[0]), runs));
    tLarge = Math.min(tLarge, await fastestMs(makeWork(used[1]), runs));
  }
  const ratio = tLarge / tSmall;
  return { tSmall, tLarge, k, limit, ratio, sizes: used, factor, notChecked, superlinear: ratio >= limit };
}

/** Assert the work grows no faster than ~linearly between the two sizes. */
async function assertNotSuperlinear(assert, label, makeWork, opts) {
  if (!opts || !Array.isArray(opts.sizes) || opts.sizes.length !== 2 || !(opts.sizes[1] > opts.sizes[0] * 2)) {
    throw new TypeError('assertNotSuperlinear needs sizes: [small, large] with large more than twice small');
  }
  const m = await measureGrowth(makeWork, opts);
  assert.ok(
    m.superlinear || !m.notChecked,
    `${label}: not checked: budget (${opts.budgetMs || BUDGET_MS} ms CPU) ran out at x${m.factor} of the given sizes, before the window was high enough to judge`,
  );
  assert.ok(
    !m.superlinear,
    `${label}: ${m.tSmall.toFixed(1)} ms at ${m.sizes[0]} -> ${m.tLarge.toFixed(1)} ms at ${m.sizes[1]} ` +
    `(x${m.k} input, x${m.ratio.toFixed(1)} time; linear is ~x${m.k}, the limit x${m.limit.toFixed(1)}): super-linear growth`,
  );
  return m;
}

module.exports = { assertNotSuperlinear, measureGrowth };
