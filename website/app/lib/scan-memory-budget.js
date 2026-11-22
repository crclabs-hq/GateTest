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

/** The least a child can be given and still run the engine on a real repository; below it scans report engine:memory-budget. */
const MIN_CHILD_HEAP_MB = 256;

/**
 * The largest result a child may hand back, in bytes. The child writes it to a file in the job's own
 * directory (never over IPC) and the parent stats the file before it reads it. Sized from measurement:
 * RESULT_SIZE_NOTE in tests/scan-oom-isolation.test.js. A parent parses it with a heap cost of about
 * RESULT_PARSE_FACTOR x its size, per slot: the arithmetic test keeps slots x cap x factor under a quarter
 * of the web heap.
 */
const RESULT_MAX_BYTES = 16 * 1024 * 1024;
const RESULT_PARSE_FACTOR = 5;

/**
 * Why a hosted engine run did not finish, and what the queue does about it. One definition: dispatch
 * classifies, the executor maps, scan-queue-store.js decides retry. `terminal` = retrying meets the same
 * wall (size, time, budget); not terminal = a transient fault the queue's normal attempts may clear.
 */
const ENGINE_REASONS = Object.freeze({
  'engine:out-of-memory': { terminal: true, text: 'The scan ran out of memory on this repository, so it was not checked. This is not a finding in your code.' },
  'engine:result-too-large': { terminal: true, text: 'The scan produced a result larger than the server accepts, so it was not checked. This is not a finding in your code.' },
  'engine:memory-budget': { terminal: true, text: 'The server did not have enough free memory to run a scan, so it was not checked. This is not a finding in your code.' },
  'engine:timeout': { terminal: true, text: 'The scan did not finish inside its time budget, so it was not checked. This is not a finding in your code.' },
  'engine:could-not-start': { terminal: false, text: 'The scan engine could not be started on the server, so it was not checked; it will be tried again. This is not a finding in your code.' },
  'engine:crashed': { terminal: false, text: 'The scan engine stopped unexpectedly, so it was not checked; it will be tried again. This is not a finding in your code.' },
});

/** The scan outcome when the engine ran out of memory: terminal for that attempt, never a finding. */
const OUT_OF_MEMORY_NOT_CHECKED = 'engine:out-of-memory';
const OUT_OF_MEMORY_REASON = ENGINE_REASONS[OUT_OF_MEMORY_NOT_CHECKED].text;

/** @param {unknown} reason @returns {boolean} true when `reason` is a hosted-engine reason that retrying cannot change */
function isTerminalEngineReason(reason) {
  const r = typeof reason === 'string' ? ENGINE_REASONS[reason] : undefined;
  return Boolean(r && r.terminal);
}

/** The largest child heap that keeps `slots` children plus a web heap of `webHeapMb` inside `maxMb` x the margin. */
function childHeapRoomMb({ maxMb, webHeapMb, slots }) {
  const n = Number.isInteger(slots) && slots > 0 ? slots : 1;
  const room = Math.floor(maxMb * MARGIN_RATIO) - webHeapMb - RUNTIME_OVERHEAD_MB * (n + 1);
  return Math.floor(room / n);
}

/** The largest worker heap that keeps `slots` workers plus the web process inside the margin (the unit's own numbers). */
function maxWorkerHeapMb(slots) {
  return Math.max(64, childHeapRoomMb({ maxMb: UNIT_MEMORY_MAX_MB, webHeapMb: WEB_HEAP_MB, slots }));
}

/** Everything the unit can be asked to hold at once, at `slots` workers of `workerMb`. */
function worstCaseMb(slots, workerMb) {
  return WEB_HEAP_MB + slots * workerMb + RUNTIME_OVERHEAD_MB * (slots + 1);
}

const MIB = 1024 * 1024;

/**
 * The cgroup memory limit of this process, in MB, or null (unlimited, unreadable, not Linux). cgroup v2
 * (`memory.max`: a number or "max") then v1 (`memory.limit_in_bytes`: a huge number means unlimited).
 * @param {{readFile?: (p: string) => string, platform?: string}} [io]
 * @returns {{mb: number|null, source: string}}
 */
function readCgroupMaxMb({ readFile = (p) => require('fs').readFileSync(p, 'utf8'), platform = process.platform } = {}) {
  if (platform !== 'linux') return { mb: null, source: 'not-linux' };
  for (const [file, source] of [['/sys/fs/cgroup/memory.max', 'cgroup-v2'], ['/sys/fs/cgroup/memory/memory.limit_in_bytes', 'cgroup-v1']]) {
    let text;
    try { text = String(readFile(file)).trim(); } catch { continue; } // error-ok: the file is simply absent on the other cgroup version
    if (text === 'max') return { mb: null, source: `${source}:unlimited` };
    if (!/^\d+$/.test(text)) continue;
    const bytes = Number(text);
    if (bytes >= 2 ** 50) return { mb: null, source: `${source}:unlimited` };
    return { mb: Math.floor(bytes / MIB), source };
  }
  return { mb: null, source: 'unreadable' };
}

/**
 * The budget as this box actually is, computed from the SAME constants: the live cgroup limit, the live web
 * heap limit (V8's), the slot count. `childHeapMb` is the configured child heap clamped to what fits (0 =
 * below MIN_CHILD_HEAP_MB: scans report engine:memory-budget). `holds`: true when the configured heap fits
 * as is, false when it was clamped or does not fit, 'not_checked' when the limit cannot be read.
 * @param {{configuredMb?: number, slots: number, cgroupMaxMb?: number|null, webHeapLimitMb: number}} live
 * @returns {{cgroupMaxMb: number|null, webHeapLimitMb: number, childHeapMb: number, slots: number, holds: boolean|'not_checked'}}
 */
function evaluateLiveBudget({ configuredMb = ENGINE_WORKER_HEAP_MB_DEFAULT, slots, cgroupMaxMb = null, webHeapLimitMb }) {
  const n = Number.isInteger(slots) && slots > 0 ? slots : 1;
  if (typeof cgroupMaxMb !== 'number') return { cgroupMaxMb: null, webHeapLimitMb, childHeapMb: configuredMb, slots: n, holds: 'not_checked' };
  const room = childHeapRoomMb({ maxMb: cgroupMaxMb, webHeapMb: webHeapLimitMb, slots: n });
  if (room < MIN_CHILD_HEAP_MB) return { cgroupMaxMb, webHeapLimitMb, childHeapMb: 0, slots: n, holds: false };
  const childHeapMb = Math.min(configuredMb, room);
  return { cgroupMaxMb, webHeapLimitMb, childHeapMb, slots: n, holds: childHeapMb === configuredMb };
}

module.exports = {
  WEB_HEAP_MB, ENGINE_WORKER_HEAP_MB_DEFAULT, RUNTIME_OVERHEAD_MB, UNIT_MEMORY_MAX_MB, UNIT_MEMORY_HIGH_MB,
  MARGIN_RATIO, MIN_CHILD_HEAP_MB, RESULT_MAX_BYTES, RESULT_PARSE_FACTOR, ENGINE_REASONS,
  OUT_OF_MEMORY_NOT_CHECKED, OUT_OF_MEMORY_REASON, isTerminalEngineReason,
  maxWorkerHeapMb, worstCaseMb, childHeapRoomMb, readCgroupMaxMb, evaluateLiveBudget,
};
