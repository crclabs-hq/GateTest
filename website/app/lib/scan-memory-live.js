'use strict';

/**
 * The memory budget measured on THIS box, once per process (scan-memory-budget.js holds the constants).
 *
 * The unit file that carries NODE_OPTIONS, MemoryHigh and MemoryMax is installed only by
 * scripts/new-box/bootstrap.sh (a deploy pulls, builds and restarts; the deploy user may not change unit
 * files, infra/polkit/50-gatetest-restart-web.rules), so new code can run under the OLD limits. This reads
 * the limits the process really has, runs the same arithmetic, and clamps the engine child heap to what
 * fits. It never crashes the web process: an unreadable limit is `not_checked`, a box too small for a
 * child is `holds: false` with `childHeapMb: 0` (scans then report engine:memory-budget).
 */

const os = require('os');
const v8 = require('v8');
const budget = require('./scan-memory-budget.js');

const KEY = Symbol.for('gatetest.scan-memory-live');
const MIB = 1024 * 1024;

/**
 * @param {{env?: Record<string,string|undefined>, readFile?: Function, platform?: string, heapLimitBytes?: number, slots?: number, log?: (m: string) => void, fresh?: boolean}} [io]
 * @returns {{cgroupMaxMb: number|null, webHeapLimitMb: number, childHeapMb: number, slots: number, holds: boolean|'not_checked', cgroupSource: string}}
 */
function liveMemoryBudget(io = {}) {
  const { env = process.env, fresh = false, log = (m) => console.warn(m) } = io;
  if (!fresh && globalThis[KEY]) return globalThis[KEY];
  // eslint-disable-next-line global-require
  const slots = io.slots !== undefined ? io.slots : require('./scan-queue-store.js').scanConcurrency(env);
  const cg = budget.readCgroupMaxMb({ readFile: io.readFile, platform: io.platform });
  const webHeapLimitMb = Math.round((io.heapLimitBytes !== undefined ? io.heapLimitBytes : v8.getHeapStatistics().heap_size_limit) / MIB);
  const text = env.GATETEST_ENGINE_WORKER_HEAP_MB;
  const configured = /^[1-9][0-9]*$/.test(String(text || '').trim()) ? Number(String(text).trim()) : budget.ENGINE_WORKER_HEAP_MB_DEFAULT;
  const live = { ...budget.evaluateLiveBudget({ configuredMb: configured, slots, cgroupMaxMb: cg.mb, webHeapLimitMb }), cgroupSource: cg.source };
  if (live.holds === false) {
    log(`[scan-memory] the box's limits do not hold the configured budget: cgroup ${live.cgroupMaxMb} MB, web heap limit ${webHeapLimitMb} MB, ${slots} slot(s); engine child heap ${live.childHeapMb === 0 ? 'cannot be given (scans report engine:memory-budget)' : `clamped to ${live.childHeapMb} MB`}. Install infra/systemd/gatetest-web.service (docs/deploy/PULL-DEPLOY.md, "The unit file").`);
  } else if (live.holds === 'not_checked') {
    log(`[scan-memory] memory budget not checked (${cg.source}); using ${live.childHeapMb} MB per engine child as configured`);
  }
  if (!io.fresh || io.cache === true) globalThis[KEY] = live;
  return live;
}

/** @returns {number} the engine child heap in MB for this box, 0 when the box cannot give a child enough */
function liveChildHeapMb(io) { return liveMemoryBudget(io).childHeapMb; }

module.exports = { liveMemoryBudget, liveChildHeapMb };
