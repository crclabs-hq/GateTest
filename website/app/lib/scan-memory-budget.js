'use strict';

/**
 * The memory budget of the box's web unit, in one place (Doctrine 4).
 *
 * A hosted scan's engine runs in a child PROCESS with its own `--max-old-space-size`
 * (cli-engine-runner.js `runFullEngineInChild`). Measured 2026-11-22 on production: while the
 * engine ran on a worker THREAD with a heap limit, V8's fatal out-of-memory path aborted the whole
 * web process (exit 134, "Reached heap limit", 61 times in 24 h) and every scan in flight died
 * with it. The invariant this file states: the limits below, at the configured number of scan
 * slots, fit inside the unit's MemoryMax with a margin (children share the unit's cgroup), so a
 * runaway scan ends its OWN child and never the site.
 *
 * `infra/systemd/gatetest-web.service` carries the same numbers (NODE_OPTIONS, MemoryHigh,
 * MemoryMax); tests/scan-oom-isolation.test.js parses the unit and fails when it disagrees.
 */

/** Old-generation heap of the web process itself, as `--max-old-space-size` in the unit. */
const WEB_HEAP_MB = 768;
/** Default old-generation heap of ONE engine child process (one scan slot). */
const ENGINE_WORKER_HEAP_MB_DEFAULT = 704;
/** RSS beyond the V8 old-space limit, per process: young generation, code, malloc'd buffers, the runtime. */
const RUNTIME_OVERHEAD_MB = 192;
/** The unit's hard limit (infra/systemd/gatetest-web.service MemoryMax) and throttle (MemoryHigh). */
const UNIT_MEMORY_MAX_MB = 3072;
const UNIT_MEMORY_HIGH_MB = 2560;
/** Headroom kept under MemoryMax: the sum of limits may use at most this share of it. */
const MARGIN_RATIO = 0.92;

/** The scan outcome when the engine ran out of memory: terminal for that attempt, never a finding. */
const OUT_OF_MEMORY_NOT_CHECKED = 'engine:out-of-memory';
const OUT_OF_MEMORY_REASON = 'The scan ran out of memory on this repository, so it was not checked. This is not a finding in your code.';

/** The largest worker heap that keeps `slots` workers plus the web process inside the margin. */
function maxWorkerHeapMb(slots) {
  const n = Number.isInteger(slots) && slots > 0 ? slots : 1;
  const room = Math.floor(UNIT_MEMORY_MAX_MB * MARGIN_RATIO) - WEB_HEAP_MB - RUNTIME_OVERHEAD_MB * (n + 1);
  return Math.max(64, Math.floor(room / n));
}

/** Everything the unit can be asked to hold at once, at `slots` workers of `workerMb`. */
function worstCaseMb(slots, workerMb) {
  return WEB_HEAP_MB + slots * workerMb + RUNTIME_OVERHEAD_MB * (slots + 1);
}

module.exports = {
  WEB_HEAP_MB, ENGINE_WORKER_HEAP_MB_DEFAULT, RUNTIME_OVERHEAD_MB, UNIT_MEMORY_MAX_MB, UNIT_MEMORY_HIGH_MB,
  MARGIN_RATIO, OUT_OF_MEMORY_NOT_CHECKED, OUT_OF_MEMORY_REASON, maxWorkerHeapMb, worstCaseMb,
};
