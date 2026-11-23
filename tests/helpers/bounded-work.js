'use strict';

/**
 * Machine-independent complexity checks for tests (Doctrine 8, 14).
 *
 * An absolute millisecond bound ("this took under 2 s") tests the runner's
 * load, not the code: PR 7751's merge gate failed on one (took 6473 ms on a
 * runner with load 19). A complexity bug (catastrophic backtracking, O(n^2))
 * is a statement about how time GROWS with input, which does not depend on how
 * fast the machine is. So we time the same work at a small and a large input
 * and compare the two.
 *
 * `assertNotSuperlinear(assert, label, makeWork, { sizes: [small, large] })`
 *   makeWork(size) builds the input OUTSIDE the clock and returns a thunk that
 *   does only the measured work (it may return a promise).
 *   The check asserts
 *       cost(large) / cost(small)  <  k ^ 1.5      where k = large / small
 *   Linear work gives a ratio near k; quadratic gives k^2; the threshold k^1.5
 *   sits between them (k = 8: linear ~8, quadratic ~64, limit ~22.6).
 *
 * `assertNotSuperlinear(assert, label, null, { sizes, count: (n) => steps })`
 *   COUNT MODE, the strongest form: when the code under test exposes a
 *   deterministic operation counter (steps taken, nodes visited, regex
 *   retries), assert on the counts. Nothing can disturb a count: no load, no
 *   clock, no sampling. Prefer it wherever the code offers one; `count(n)` may
 *   return a promise, and when `count` is given `makeWork` is not run.
 *
 * Time mode, and why it resists load (merge gate, 2026-11-14: six PRs failed
 * tests/bounded-work.test.js with the small size clean at 2.3 ms and the large
 * size's BEST of 4-8 samples at 71-128 ms, x31-x55 against a limit of x22.6):
 *   1. The clock is the CPU time of the thread that runs the work (the main
 *      thread: process.threadCpuUsage user + system), not the wall clock and not
 *      the whole process. A busy neighbour stretches wall time by (runnable
 *      processes / cores) but takes nothing off the CPU time this thread is
 *      charged, so most of the theft is never measured at all.
 *      Why the thread and not the process (merge gate, 2026-11-17: ssrf-guard-clause
 *      x26.7 and x29.1, forensic-stub-outcome x23.6, against a limit of x22.6, on
 *      linear code): process CPU also counts V8's helper threads (parallel and
 *      concurrent GC, background compilation). The small size has GC-free calls,
 *      so its minimum carries no GC; every call of the large size allocates past
 *      the young generation and pays a collection, much of it on helper threads
 *      whose CPU grows when they are preempted mid-collection. Measured on one
 *      long ssrf line: at 4000 units the fastest call spent 0 % off the main
 *      thread, at 32000 units 40 % (53.2 ms process, 32.7 ms main thread), so
 *      the process ratio was x13 at rest and reached x29 under load while the
 *      main-thread ratio stays near the linear x8.
 *      Where the runtime has no per-thread clock (no process.threadCpuUsage) the
 *      process clock is the fallback; `CLOCK_KIND` says which one is in use.
 *      CAVEAT: this clock does not see WAITING (sleep, I/O wait, child
 *      processes) nor work handed to other threads (libuv's pool: async fs,
 *      zlib, crypto). A caller whose cost is waiting or off-thread work must
 *      pass the wall clock, `clock: () => performance.now()`, and then owns the
 *      load tolerance that implies; none of the callers in this repo measures
 *      waiting, and none times work whose cost is mostly off the main thread.
 *   2. The estimator is a MINIMUM over many samples, and the number of samples
 *      is adaptive, not fixed: the two sizes are sampled in alternating blocks
 *      until neither minimum has improved by more than 3 % for one round
 *      (floor of 2 rounds, a CPU budget, and a hard cap on rounds). One
 *      undisturbed sample per size is enough; a fixed 4-8 samples did not
 *      guarantee even one on the size whose samples are single long calls.
 *   3. On a miss it does not fail on the first look: it keeps sampling both
 *      sizes (interleaved, same accumulators) on a larger budget, and fails
 *      only when the minima still say super-linear after that.
 *   (When `maxRounds` is passed the CPU budget is hard; the defaults keep a floor of 6 rounds' worth.)
 *   The minimum can only move toward the truth: extra samples lower either
 *   minimum, and a real quadratic stays far over the limit at any sample.
 *
 * A work that never returns is caught by the runner's per-file timeout; that
 * is the right owner for "hang", not a number in the test.
 */

const MIN_BATCH_MS = 5;
// A batch spans at least this many steps of the clock, so rounding to its tick moves one reading by a
// quarter at most. A Linux runner's thread clock steps in scheduler ticks of a few ms; 4096 reps of a
// 0.0006 ms work there were one 2.6 ms batch that read 0, "too fast to time" (merge gate run 2341).
const TICKS_PER_BATCH = 4;
const MAX_REPS = 1 << 22; // a ceiling on reps per batch, reached only by work far cheaper than a microsecond
const CLOCK_PROBE_MS = 25; // real CPU the step probe may spin: over two 10 ms ticks (HZ=100); a virtual clock that moves only with the work never steps
const DEFAULT_RUNS = 5;
const TARGET_MS = 100; // climb until the large run takes this long (a gauge for the climb, never asserted)
const MAX_ESCALATION = 64;
const BUDGET_FACTOR = 400; // the climb may spend this many times the base window's own CPU cost (or 40 x targetMs), so a slow machine gets proportionally more
const MIN_ROUNDS = 2; // sampling rounds before "stable" may end the sampling
const STABLE_ROUNDS = 1; // consecutive rounds in which neither minimum improved by more than IMPROVED
const IMPROVED = 0.03;
const MAX_ROUNDS = 16;
const SAMPLING_BUDGET_MS = 400; // CPU the first sampling phase may spend (or 6 rounds' worth, if larger)
const MISS_BUDGET_FACTOR = 2; // the confirm-before-failing phase may spend this many times that
const MISS_STABLE_ROUNDS = 2;

/** Which CPU clock `cpuClock` reads: 'thread' (the calling thread only) where the runtime has one, else 'process'. */
const CLOCK_KIND = typeof process.threadCpuUsage === 'function' ? 'thread' : 'process';
/** Cumulative CPU milliseconds (user + system) of the calling thread, or of the process as the fallback. Only differences are meaningful. */
const cpuClock = CLOCK_KIND === 'thread'
  ? () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; }
  : () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };

async function batchMs(thunk, reps, clock, factor = 1) {
  const t0 = clock();
  for (let i = 0; i < reps; i += 1) await thunk();
  if (factor > 1) { // self-test seam: burn (factor - 1) x this batch's own cost inside the timed region
    const own = clock() - t0;
    const end = cpuClock() + own * (factor - 1);
    while (cpuClock() < end);
  }
  return clock() - t0;
}

/** The step `clock` advances by on its own, in ms: spin until it moves; 0 when it does not move within CLOCK_PROBE_MS. */
function clockStepMs(clock) {
  const t0 = clock();
  const until = cpuClock() + CLOCK_PROBE_MS;
  let t = t0;
  while (t === t0 && cpuClock() < until) t = clock();
  return t > t0 ? t - t0 : 0;
}

/**
 * Warm `thunk` up and pick the batch size that makes one timed batch long enough to read the clock:
 * MIN_BATCH_MS, or TICKS_PER_BATCH steps of a coarse clock, whichever is longer.
 */
async function calibrate(thunk, clock, maxReps = MAX_REPS) {
  await thunk(); // warm-up: JIT, regex compilation, lazy requires
  const targetMs = Math.max(MIN_BATCH_MS, TICKS_PER_BATCH * clockStepMs(clock));
  let reps = 1;
  while (reps < maxReps && (await batchMs(thunk, reps, clock)) < targetMs) reps *= 4;
  return { reps, targetMs, maxReps };
}

/**
 * One per-call sample of `thunk`, in CPU ms, or Infinity when none could be taken. Calibration runs on a cold
 * thunk; the JIT then makes the same work several times cheaper, and a batch sized for the cold cost can span
 * less than one clock tick and read 0 (merge-train preview for #9367, 2026-11-20: hasUseClientDirective "too fast
 * to time at x64"; a 0 reading on the LARGE size would instead pass anything as "ratio 0"). A batch that reads under
 * half the calibrated target is not a measurement (its tick rounding is a large share of it): grow the batch x4 and
 * take it again, up to MAX_REPS. Growth is remembered in `state.reps`. At the cap a positive reading is still taken;
 * a 0 never is, so work that stays unmeasurable even there ends as `notChecked`, never as a pass.
 */
async function sampleMs(thunk, state, clock, stretch) {
  if (state.unmeasurable) return Infinity; // a batch of MAX_REPS already read 0: more of the same costs time and tells nothing
  for (;;) {
    const ms = await batchMs(thunk, state.reps, clock, stretch);
    if (ms >= state.targetMs / 2 && ms > 0) return ms / state.reps;
    if (state.reps >= state.maxReps) { state.unmeasurable = ms <= 0; return ms > 0 ? ms / state.reps : Infinity; }
    state.reps = Math.min(state.reps * 4, state.maxReps);
  }
}

/**
 * Sampler over two thunks: per-call CPU milliseconds, the fastest seen so far for each size.
 * Samples go in ROUNDS (a block of runs of the small one, a block of the large one, then again):
 * timing each size once, in one block, lets a single burst of theft land on one size (on the
 * small one it inflates the base of the ratio and a quadratic passes as linear, merge gate run 1432;
 * on the large one it fails linear work). Blocks, not a per-run alternation: a work may keep a cache
 * keyed on its last input (the console-intent scan does), and switching input on every run would
 * measure the cache miss. `refine` adds rounds until both minima are stable or the budget is spent,
 * and may be called again on the same sampler: the minima only ever fall.
 */
async function makeSampler(small, large, runs, clock, disturb, limits) {
  const stateSmall = await calibrate(small, clock, limits.maxReps);
  const stateLarge = await calibrate(large, clock, limits.maxReps);
  const perBlock = Math.max(2, Math.ceil(runs / 2)); // 3 samples a size a round at the default 5 runs: the happy path (2 rounds) costs what the old fixed 2 x 3 did
  const best = { small: Infinity, large: Infinity };
  let rounds = 0;
  let roundCost = 0;
  const seen = { small: 0, large: 0 };
  const stretchFor = (which) => { const n = seen[which]; seen[which] += 1; return disturb ? Number(disturb(which, n)) || 1 : 1; };
  const round = async () => {
    const t0 = clock();
    for (let i = 0; i < perBlock; i += 1) best.small = Math.min(best.small, await sampleMs(small, stateSmall, clock, stretchFor('small')));
    for (let i = 0; i < perBlock; i += 1) best.large = Math.min(best.large, await sampleMs(large, stateLarge, clock, stretchFor('large')));
    rounds += 1;
    roundCost = Math.max(roundCost, clock() - t0);
  };
  const refine = async (budgetMs, stableNeeded) => {
    const spent0 = clock();
    let stable = 0;
    const startRounds = rounds;
    while (rounds < limits.maxRounds) {
      const before = { small: best.small, large: best.large };
      await round();
      const improved = best.small < before.small * (1 - IMPROVED) || best.large < before.large * (1 - IMPROVED);
      stable = improved ? 0 : stable + 1;
      if (rounds - startRounds >= limits.minRounds && stable >= stableNeeded) break;
      if (rounds - startRounds >= limits.minRounds && clock() - spent0 > Math.max(budgetMs, limits.floorRounds * roundCost)) break;
    }
  };
  return { best, refine, rounds: () => rounds };
}

/** CPU milliseconds one warm call of `thunk` takes on `cpuClock`; load on the machine barely moves it. */
async function cpuMs(thunk) {
  await thunk();
  const c0 = cpuClock();
  await thunk();
  return cpuClock() - c0;
}

/**
 * Count mode: the ratio of two deterministic step counts. No clock, no sampling, no escalation.
 */
async function measureSteps({ sizes, count }) {
  const [a, b] = sizes;
  const cSmall = Number(await count(a));
  const cLarge = Number(await count(b));
  const k = b / a;
  const limit = k ** 1.5;
  const ratio = cLarge / cSmall;
  const notChecked = !(cSmall > 0 && Number.isFinite(cLarge) && Number.isFinite(ratio));
  return { mode: 'count', tSmall: cSmall, tLarge: cLarge, k, limit, ratio, sizes: [a, b], factor: 1, stoppedEarly: false, notChecked, superlinear: !notChecked && ratio >= limit };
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
 * and the minimum of the samples is kept. The climb is extra power on top of the base window, never a
 * requirement: its CPU budget scales with the base window's own cost (BUDGET_FACTOR x, so a slow
 * machine gets proportionally more; `budgetMs` overrides), and when it runs out the highest window
 * reached is judged: super-linear still fails, a clean ratio passes with `stoppedEarly: true` and a
 * one-line note on stderr. `notChecked` is only for a window too fast to time.
 * `samplingBudgetMs`, `minRounds` and `maxRounds` bound the sampling (CPU ms; defaults 400, 2, 40); a caller
 * that passes `maxRounds` also drops the 12-rounds floor on the budget, which is how the self-tests keep small.
 * `maxReps` caps the reps in one timed batch (default MAX_REPS); a self-test of a clock that never moves passes a small one so it does not spin millions of calls.
 * Two seams exist for the self-tests only: `clock` (default: `cpuClock`, the main thread's CPU time), a function returning
 * cumulative ms, and `disturb(which, index)`, called before each timed sample ('small' | 'large', the
 * index counting that size's samples), returning a stretch factor (1 = leave it alone) that is burnt
 * as a busy-wait inside the sample: simulated CPU theft aimed at one size.
 */
async function measureGrowth(makeWork, opts) {
  if (typeof opts.count === 'function') return measureSteps(opts);
  const { sizes, runs = DEFAULT_RUNS, maxEscalation = MAX_ESCALATION, targetMs = TARGET_MS, budgetMs, clock = cpuClock, disturb } = opts;
  const [small0, large0] = sizes;
  const k = large0 / small0;
  let factor = 1;
  // The climb is gauged in CPU time, not wall time: a loaded machine stretches the wall clock, which
  // would stop the climb sooner and leave the quadratic term smaller next to the linear one.
  const cpu0 = cpuClock();
  const spentMs = () => cpuClock() - cpu0;
  let stoppedEarly = false;
  let budget = budgetMs;
  while (factor < maxEscalation) {
    const cost = await cpuMs(makeWork(large0 * factor));
    if (budget === undefined) budget = Math.max(BUDGET_FACTOR * cost, 40 * targetMs);
    if (cost >= targetMs) break;
    // `>=`, not `>`: a first window cheaper than the CPU clock's resolution reads 0 ms spent, and
    // `0 > 0` doubled a climb whose budget was 0 (CI run 2266, bounded-work.test.js CONTROL 5).
    if (spentMs() >= budget) { stoppedEarly = true; break; }
    factor *= 2;
  }
  if (stoppedEarly) {
    process.stderr.write(`bounded-work: climb stopped early at x${factor} of the given sizes (CPU budget ${budget.toFixed(0)} ms spent); judged that window\n`);
  }
  const used = [small0 * factor, large0 * factor];
  const sampler = await makeSampler(makeWork(used[0]), makeWork(used[1]), runs, clock, disturb, { maxReps: opts.maxReps || MAX_REPS, minRounds: opts.minRounds || MIN_ROUNDS, maxRounds: opts.maxRounds || MAX_ROUNDS, floorRounds: opts.maxRounds ? 0 : 6 });
  const sampling = opts.samplingBudgetMs === undefined ? SAMPLING_BUDGET_MS : opts.samplingBudgetMs;
  await sampler.refine(sampling, STABLE_ROUNDS);
  const limit = k ** 1.5;
  const suspectFrom = k ** 1.25;
  if (sampler.best.large / sampler.best.small >= suspectFrom) {
    // Confirm before failing AND before passing a near miss. A real super-linear term shows again at every
    // sample, one disturbed sample does not: keep sampling both sizes on a bigger budget; the minima only fall.
    // The near-miss band [k^1.25, k^1.5) is confirmed too: linear work sits near k, far below it, but the
    // same theft that inflates the SMALL minimum (its few clean samples all stolen from, real contention
    // on top of the injected one) pulls a quadratic ratio under the limit and it passes as linear. More
    // samples can only lower the small minimum toward its truth, so a quadratic is then caught and
    // linear work, whose ratio never reached the band, pays nothing.
    await sampler.refine(sampling * MISS_BUDGET_FACTOR, MISS_STABLE_ROUNDS);
  }
  const tSmall = sampler.best.small;
  const tLarge = sampler.best.large;
  const ratio = tLarge / tSmall;
  // Not checked only when even the window reached could not be measured; the base window is always judged.
  const notChecked = !(Number.isFinite(tSmall) && tSmall > 0 && Number.isFinite(tLarge) && tLarge > 0 && Number.isFinite(ratio));
  return { mode: 'time', tSmall, tLarge, k, limit, ratio, sizes: used, factor, stoppedEarly, notChecked, rounds: sampler.rounds(), superlinear: ratio >= limit };
}

/** Assert the work grows no faster than ~linearly between the two sizes. */
async function assertNotSuperlinear(assert, label, makeWork, opts) {
  if (!opts || !Array.isArray(opts.sizes) || opts.sizes.length !== 2 || !(opts.sizes[1] > opts.sizes[0] * 2)) {
    throw new TypeError('assertNotSuperlinear needs sizes: [small, large] with large more than twice small');
  }
  if (typeof opts.count !== 'function' && typeof makeWork !== 'function') {
    throw new TypeError('assertNotSuperlinear needs makeWork(size), or opts.count(size) for count mode');
  }
  const m = await measureGrowth(makeWork, opts);
  if (m.mode === 'count') {
    assert.ok(!m.notChecked, `${label}: not checked: the step count at ${m.sizes[0]} was ${m.tSmall} (need a positive, finite count at both sizes)`);
    assert.ok(
      !m.superlinear,
      `${label}: ${m.tSmall} steps at ${m.sizes[0]} -> ${m.tLarge} steps at ${m.sizes[1]} ` +
      `(x${m.k} input, x${m.ratio.toFixed(1)} steps; linear is ~x${m.k}, the limit x${m.limit.toFixed(1)}): super-linear growth`,
    );
    return m;
  }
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

module.exports = { assertNotSuperlinear, measureGrowth, cpuClock, CLOCK_KIND };
