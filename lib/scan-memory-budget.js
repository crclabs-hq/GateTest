'use strict';

/**
 * The memory budget of the box's web unit, in one place (Doctrine 4).
 *
 * A hosted scan's engine runs in a child PROCESS with its own `--max-old-space-size`
 * (cli-engine-runner.js `runFullEngineInChild`). Measured 2026-11-22 on production: while the
 * engine ran on a worker THREAD with a heap limit, V8's fatal out-of-memory path aborted the whole
 * web process (exit 134, "Reached heap limit", 61 times in 24 h) and every scan in flight died
 * with it. The invariant this file states: the planned peak of the web process plus its engine
 * children (they share the unit's cgroup) stays under the cgroup's `memory.high` (the throttle
 * point: 18,577 high events were measured on the box) with a margin, so a runaway scan ends its
 * OWN child and never the site, and the cgroup is not throttled by the plan itself.
 *
 * Two units exist on the box over time, and the plan is made from the LIVE limits of whichever is
 * installed (scan-memory-live.js), re-evaluated at every scan start:
 *   old unit  MemoryHigh 1536M, MemoryMax 2G, no heap bound (the web process measured RSS 1,210 MB, V8 limit 2,003 MB)
 *   new unit  `infra/systemd/gatetest-web.service`: NODE_OPTIONS=--max-old-space-size=640, MemoryHigh 2560M, MemoryMax 2816M
 * `BUDGET_TABLE` below is the arithmetic for both, asserted by tests/scan-oom-isolation.test.js.
 * `infra/systemd/gatetest-web.service` carries the unit's numbers; the test parses it and fails on a mismatch.
 */

/** Old-generation heap of the web process itself, as `--max-old-space-size` in the unit. */
const WEB_HEAP_MB = 640;
/** Default old-generation heap of ONE engine child process (one scan slot). */
const ENGINE_WORKER_HEAP_MB_DEFAULT = 512;
/** RSS beyond the V8 old-space limit, per process: young generation, code, malloc'd buffers, the runtime. */
const RUNTIME_OVERHEAD_MB = 192;
/** The unit's hard limit (infra/systemd/gatetest-web.service MemoryMax) and throttle (MemoryHigh). */
const UNIT_MEMORY_MAX_MB = 2816;
const UNIT_MEMORY_HIGH_MB = 2560;
/** Headroom kept under the throttle point: the plan may use at most this share of memory.high (or memory.max if smaller). */
const MARGIN_RATIO = 0.92;
/** The web process is planned at its measured RSS plus this headroom, never below WEB_FLOOR_MB. */
const WEB_HEADROOM_MB = 128;
const WEB_FLOOR_MB = 512;

/** The least a child can be given and still run the engine on a real repository; below it the scan is deferred (engine:memory-budget). */
const MIN_CHILD_HEAP_MB = 256;

/**
 * The largest result a child may hand back, in bytes. The child writes it to a file in the job's own
 * directory (never over a message channel) and the parent lstat/fstats the file and reads at most this many
 * bytes before it parses. Sized from measurement (tests/scan-oom-isolation.test.js): this repository's full-suite
 * result is 1.34 MB. A parent parses it with a heap cost of about RESULT_PARSE_FACTOR x its size, per slot.
 */
const RESULT_MAX_BYTES = 16 * 1024 * 1024;
const RESULT_PARSE_FACTOR = 5;
/**
 * Bound on the PARSE, checked in one pass over the bytes before JSON.parse: structural tokens ([ { ,) per byte.
 * Measured on a real full-suite result: 0.0268 per byte (27,403 tokens in 1,022,178 bytes); the limit is four times
 * that, and an absolute ceiling keeps the parse near RESULT_PARSE_FACTOR x the cap. `[{},{},...]` is 1 per byte.
 */
const RESULT_MAX_TOKENS_PER_BYTE = 0.11;
const RESULT_MAX_TOKENS = 1000000;

/**
 * Why a hosted engine run did not finish, and what the queue does about it. One definition: dispatch
 * classifies, the executor maps, scan-queue-store.js decides retry. `terminal` = retrying meets the same
 * wall (size, time); not terminal = a transient fault the queue's normal attempts may clear.
 */
const ENGINE_REASONS = Object.freeze({
  'engine:out-of-memory': { terminal: true, text: 'The scan ran out of memory on this repository, so it was not checked. This is not a finding in your code.' },
  'engine:result-too-large': { terminal: true, text: 'The scan produced a result larger than the server accepts, so it was not checked. This is not a finding in your code.' },
  'engine:timeout': { terminal: true, text: 'The scan did not finish inside its time budget, so it was not checked. This is not a finding in your code.' },
  // Deferred, not refused: the web process grew or the unit is not installed yet; the next attempt plans again.
  'engine:memory-budget': { terminal: false, text: 'The server did not have enough free memory to run this scan right now, so it was not checked; it will be tried again. This is not a finding in your code.' },
  'engine:could-not-start': { terminal: false, text: 'The scan engine could not be started on the server, so it was not checked; it will be tried again. This is not a finding in your code.' },
  // Not started: every child slot was held past the caller's deadline (or the budget was already spent). A visitor's
  // free scan is told this plainly; the queue retries it. Never a zero-module "clean" answer.
  'engine:busy': { terminal: false, text: 'Not checked: nothing was scanned because our scanners are busy. Try again in a minute, or run it locally: npx -p @gatetest/cli gatetest --suite quick' },
  'engine:crashed': { terminal: false, text: 'The scan engine stopped unexpectedly, so it was not checked; it will be tried again. This is not a finding in your code.' },
});

/** The scan outcome when the engine ran out of memory: terminal for that attempt, never a finding. */
const OUT_OF_MEMORY_NOT_CHECKED = 'engine:out-of-memory';
const OUT_OF_MEMORY_REASON = ENGINE_REASONS[OUT_OF_MEMORY_NOT_CHECKED].text;
/** The scan outcome when the box has no room for an engine child right now: deferred without spending an attempt (KI 245). */
const MEMORY_BUDGET_NOT_CHECKED = 'engine:memory-budget';

/** @param {unknown} reason @returns {boolean} true when `reason` is a hosted-engine reason that retrying cannot change */
function isTerminalEngineReason(reason) {
  const r = typeof reason === 'string' ? ENGINE_REASONS[reason] : undefined;
  return Boolean(r && r.terminal);
}

/** @param {unknown} reason @returns {boolean} true when `reason` is a memory-budget deferral (the scan did not run and keeps its attempt) */
function isMemoryDeferralReason(reason) {
  return reason === MEMORY_BUDGET_NOT_CHECKED;
}

/** @param {unknown} scanResult @returns {boolean} true when a hosted scan result was deferred for memory budget */
function isMemoryDeferralResult(scanResult) {
  if (!scanResult || typeof scanResult !== 'object') return false;
  if (isMemoryDeferralReason(scanResult.notCheckedReason)) return true;
  const meta = scanResult.engineMeta;
  return Boolean(meta && typeof meta === 'object' && (isMemoryDeferralReason(meta.engineReason) || isMemoryDeferralReason(meta.notCheckedReason)));
}

/** The most the plan may use of a cgroup: MARGIN_RATIO of the smaller of its throttle point and its hard limit. */
function planCapMb({ highMb, maxMb }) {
  const limits = [highMb, maxMb].filter((n) => typeof n === 'number' && n > 0);
  return limits.length ? Math.floor(Math.min(...limits) * MARGIN_RATIO) : null;
}

/** The web process as planned: its measured RSS plus headroom, never below the floor. */
function webPlanMb(rssMb) {
  return Math.max(Math.ceil(rssMb) + WEB_HEADROOM_MB, WEB_FLOOR_MB);
}

/**
 * The largest child heap for `n` children beside a web process planned at `webMb` inside `capMb`
 * (each child also costs RUNTIME_OVERHEAD_MB beyond its heap).
 */
function childHeapRoomMb({ capMb, webMb, n }) {
  const k = Number.isInteger(n) && n > 0 ? n : 1;
  return Math.floor((capMb - webMb) / k) - RUNTIME_OVERHEAD_MB;
}

/** The planned peak: the web process plus `n` children at `childMb`. */
function plannedPeakMb({ webMb, n, childMb }) {
  return webMb + n * (childMb + RUNTIME_OVERHEAD_MB);
}

/**
 * The plan for the next child, from numbers only (scan-memory-live.js reads them). `slots` = the queue's scan
 * concurrency. With a readable limit the plan is two children (slots) when they fit, else ONE child with the
 * clamped heap, else none (`childHeapMb: 0`: defer, engine:memory-budget). With no readable limit the plan cannot
 * be guaranteed, so it is ONE child at the configured heap clamped by the static unit numbers.
 * @returns {{childHeapMb: number, concurrent: number, plannedPeakMb: number, capMb: number|null, webMb: number, holds: boolean|'not_checked'}}
 */
function planChild({ slots, configuredMb = ENGINE_WORKER_HEAP_MB_DEFAULT, webRssMb, highMb = null, maxMb = null }) {
  const n = Number.isInteger(slots) && slots > 0 ? slots : 1;
  const webMb = webPlanMb(webRssMb);
  const known = planCapMb({ highMb, maxMb });
  const capMb = known !== null ? known : planCapMb({ highMb: UNIT_MEMORY_HIGH_MB, maxMb: UNIT_MEMORY_MAX_MB });
  const attempt = (k) => Math.min(configuredMb, childHeapRoomMb({ capMb, webMb, n: k }));
  let concurrent = known !== null ? n : 1;
  let childMb = attempt(concurrent);
  if (childMb < MIN_CHILD_HEAP_MB && concurrent > 1) { concurrent = 1; childMb = attempt(1); }
  if (childMb < MIN_CHILD_HEAP_MB) return { childHeapMb: 0, concurrent: 1, plannedPeakMb: webMb, capMb, webMb, holds: known !== null ? false : 'not_checked' };
  const holds = known === null ? 'not_checked' : concurrent === n && childMb === configuredMb;
  return { childHeapMb: childMb, concurrent, plannedPeakMb: plannedPeakMb({ webMb, n: concurrent, childMb }), capMb, webMb, holds };
}

/**
 * How many engine children one lane may hold at once, given the plan's `concurrent` (the ONE definition; the runner
 * imports it). Interactive scans (a visitor's free preview, the playground) may use every slot; queue-claimed scans
 * stop one short when there are two or more, so a slot is always free for a visitor. One slot total: no reserve is
 * possible, both lanes share it.
 * @param {number} concurrent plan.concurrent
 * @param {boolean} interactive
 * @returns {number}
 */
function laneChildLimit(concurrent, interactive) {
  const n = Number.isInteger(concurrent) && concurrent > 0 ? concurrent : 1;
  return interactive || n < 2 ? n : n - 1;
}

/** The largest worker heap that keeps `slots` workers plus the web process inside the unit's numbers (a static bound). */
function maxWorkerHeapMb(slots) {
  const capMb = planCapMb({ highMb: UNIT_MEMORY_HIGH_MB, maxMb: UNIT_MEMORY_MAX_MB });
  return Math.max(64, childHeapRoomMb({ capMb, webMb: webPlanMb(WEB_HEAP_MB + RUNTIME_OVERHEAD_MB - WEB_HEADROOM_MB), n: slots }));
}

/** Everything the unit can be asked to hold at once, at `slots` workers of `workerMb`, the web process at its heap cap. */
function worstCaseMb(slots, workerMb) {
  return plannedPeakMb({ webMb: WEB_HEAP_MB + RUNTIME_OVERHEAD_MB, n: slots, childMb: workerMb });
}

const HOST_RAM_MB = 3910;
/**
 * The arithmetic for both units on the 3,910 MB host (fixtures measured on the box 2026-11-23 by the lead: old
 * unit memory.max 2,048 MB, memory.high 1,536 MB, web RSS 1,210 MB, memory.peak 1,537 MB, 18,577 high events).
 * The new unit's web RSS under a 640 MB heap cap is NOT MEASURED: it is planned at heap cap + 192 MB of runtime (the plan adds WEB_HEADROOM_MB to RSS, so the fixture RSS is that sum minus it).
 * `left` = host RAM minus the unit's hard limit, what is left for PostgreSQL (about 30 MB per backend), Caddy
 * (38 MB), the OS, and the deploy's `next build` (its own cgroup; swap is 8 GB).
 */
const BUDGET_TABLE = Object.freeze({
  oldUnit: Object.freeze(budgetRow({ highMb: 1536, maxMb: 2048, webRssMb: 1210, slots: 2 })),
  newUnit: Object.freeze(budgetRow({ highMb: UNIT_MEMORY_HIGH_MB, maxMb: UNIT_MEMORY_MAX_MB, webRssMb: WEB_HEAP_MB + RUNTIME_OVERHEAD_MB - WEB_HEADROOM_MB, slots: 2 })),
});

function budgetRow({ highMb, maxMb, webRssMb, slots }) {
  const plan = planChild({ slots, webRssMb, highMb, maxMb });
  return { highMb, maxMb, webRssMb, slots, ...plan, hostLeftMb: HOST_RAM_MB - maxMb };
}

module.exports = {
  WEB_HEAP_MB, ENGINE_WORKER_HEAP_MB_DEFAULT, RUNTIME_OVERHEAD_MB, UNIT_MEMORY_MAX_MB, UNIT_MEMORY_HIGH_MB,
  MARGIN_RATIO, WEB_HEADROOM_MB, WEB_FLOOR_MB, MIN_CHILD_HEAP_MB, HOST_RAM_MB, BUDGET_TABLE,
  RESULT_MAX_BYTES, RESULT_PARSE_FACTOR, RESULT_MAX_TOKENS_PER_BYTE, RESULT_MAX_TOKENS, ENGINE_REASONS,
  OUT_OF_MEMORY_NOT_CHECKED, OUT_OF_MEMORY_REASON, MEMORY_BUDGET_NOT_CHECKED,
  isTerminalEngineReason, isMemoryDeferralReason, isMemoryDeferralResult,
  laneChildLimit, planCapMb, webPlanMb, childHeapRoomMb, plannedPeakMb, planChild, maxWorkerHeapMb, worstCaseMb,
};
