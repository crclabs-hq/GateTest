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
 *   warm-up, `runs` times, and the FASTEST per-call time is kept (sampled in two rounds over both sizes, so one burst of load cannot own a whole size) (the minimum is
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
const BUDGET_FACTOR = 400; // the climb may spend this many times the base window's own CPU cost (or 40 x targetMs), so a slow machine gets proportionally more

async function batchMs(thunk, reps) {
  const t0 = performance.now();
  for (let i = 0; i < reps; i += 1) await thunk();
  return performance.now() - t0;
}

/** Warm `thunk` up and pick the batch size that makes one timed batch long enough to read the clock. */
async function calibrate(thunk) {
  await thunk(); // warm-up: JIT, regex compilation, lazy requires
  let reps = 1;
  while (reps < MAX_REPS && (await batchMs(thunk, reps)) < MIN_BATCH_MS) reps *= 4;
  return reps;
}

/**
 * Fastest per-call milliseconds of two thunks, sampled in ROUNDS (a block of runs of the small one, a
 * block of the large one, then again). Timing each size once, in one block, lets a single burst of CPU
 * theft land on one size: on the small one it inflates the base of the ratio and a quadratic passes as
 * linear (merge gate run 1432); on the large one it fails linear work. Two rounds put a clean sample
 * of each size on either side of any burst, and the minimum of each is the run the machine disturbed
 * least. Blocks, not a per-run alternation: a work may keep a cache keyed on its last input (the
 * console-intent scan does), and switching input on every run would measure the cache miss.
 */
const ROUNDS = 2;

async function fastestPairMs(small, large, runs) {
  const repsSmall = await calibrate(small);
  const repsLarge = await calibrate(large);
  const perBlock = Math.max(2, Math.ceil(runs / ROUNDS));
  let bestSmall = Infinity;
  let bestLarge = Infinity;
  for (let r = 0; r < ROUNDS; r += 1) {
    for (let i = 0; i < perBlock; i += 1) bestSmall = Math.min(bestSmall, (await batchMs(small, repsSmall)) / repsSmall);
    for (let i = 0; i < perBlock; i += 1) bestLarge = Math.min(bestLarge, (await batchMs(large, repsLarge)) / repsLarge);
  }
  return { tSmall: bestSmall, tLarge: bestLarge };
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
 * and the minimum of `runs` is kept. The climb is extra power on top of the base window, never a
 * requirement: its CPU budget scales with the base window's own cost (BUDGET_FACTOR x, so a slow
 * machine gets proportionally more; `budgetMs` overrides), and when it runs out the highest window
 * reached is judged: super-linear still fails, a clean ratio passes with `stoppedEarly: true` and a
 * one-line note on stderr. `notChecked` is only for a window too fast to time.
 */
async function measureGrowth(makeWork, { sizes, runs = DEFAULT_RUNS, maxEscalation = MAX_ESCALATION, targetMs = TARGET_MS, budgetMs }) {
  const [small0, large0] = sizes;
  const k = large0 / small0;
  let factor = 1;
  // The climb is gauged in CPU time, not wall time: a loaded machine stretches the wall clock, which
  // would stop the climb sooner and leave the quadratic term smaller next to the linear one.
  const cpu0 = process.cpuUsage();
  const spentMs = () => { const d = process.cpuUsage(cpu0); return (d.user + d.system) / 1000; };
  let stoppedEarly = false;
  let budget = budgetMs;
  while (factor < maxEscalation) {
    const cost = await cpuMs(makeWork(large0 * factor));
    if (budget === undefined) budget = Math.max(BUDGET_FACTOR * cost, 40 * targetMs);
    if (cost >= targetMs) break;
    if (spentMs() > budget) { stoppedEarly = true; break; }
    factor *= 2;
  }
  if (stoppedEarly) {
    process.stderr.write(`bounded-work: climb stopped early at x${factor} of the given sizes (CPU budget ${budget.toFixed(0)} ms spent); judged that window\n`);
  }
  const used = [small0 * factor, large0 * factor];
  const small = makeWork(used[0]);
  const large = makeWork(used[1]);
  let { tSmall, tLarge } = await fastestPairMs(small, large, runs);
  const limit = k ** 1.5;
  if (tLarge / tSmall >= limit) {
    // Confirm before failing: a real super-linear term shows again, one disturbed run does not. The
    // minimum over both rounds is the run the machine disturbed least, so only the failing path pays.
    const again = await fastestPairMs(small, large, runs);
    tSmall = Math.min(tSmall, again.tSmall);
    tLarge = Math.min(tLarge, again.tLarge);
  }
  const ratio = tLarge / tSmall;
  // Not checked only when even the window reached could not be measured; the base window is always judged.
  const notChecked = !(tSmall > 0 && Number.isFinite(ratio));
  return { tSmall, tLarge, k, limit, ratio, sizes: used, factor, stoppedEarly, notChecked, superlinear: ratio >= limit };
}

/** Assert the work grows no faster than ~linearly between the two sizes. */
async function assertNotSuperlinear(assert, label, makeWork, opts) {
  if (!opts || !Array.isArray(opts.sizes) || opts.sizes.length !== 2 || !(opts.sizes[1] > opts.sizes[0] * 2)) {
    throw new TypeError('assertNotSuperlinear needs sizes: [small, large] with large more than twice small');
  }
  const m = await measureGrowth(makeWork, opts);
  assert.ok(
    !m.notChecked,
    `${label}: not checked: the work was too fast to time at x${m.factor} of the given sizes`,
  );
  assert.ok(
    !m.superlinear,
    `${label}: ${m.tSmall.toFixed(1)} ms at ${m.sizes[0]} -> ${m.tLarge.toFixed(1)} ms at ${m.sizes[1]} ` +
    `(x${m.k} input, x${m.ratio.toFixed(1)} time; linear is ~x${m.k}, the limit x${m.limit.toFixed(1)}): super-linear growth`,
  );
  return m;
}

module.exports = { assertNotSuperlinear, measureGrowth };
