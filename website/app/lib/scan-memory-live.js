'use strict';

/**
 * The memory budget measured on THIS box, at every scan start (scan-memory-budget.js holds the constants and the
 * arithmetic).
 *
 * The unit file that carries NODE_OPTIONS, MemoryHigh and MemoryMax is installed only by scripts/new-box/bootstrap.sh
 * or `sync-units.sh apply` as root (the deploy user may not change unit files, infra/polkit/50-gatetest-restart-web.rules),
 * so new code can run under the OLD limits. This reads the limits the process really has, from the process's OWN
 * cgroup (`/proc/self/cgroup`, then `<mount>/<path>/memory.max` and `memory.high`, the smallest of the path and its
 * parents), plans the engine children from them and from the web process's measured RSS, and never crashes the web
 * process: an unreadable limit is `not_checked` (one child at a time), a box that cannot give a child the minimum is
 * `childHeapMb: 0` (the scan is deferred: engine:memory-budget, retried by the queue).
 *
 * Measured on the box 2026-11-23 (the fixture of tests/scan-oom-isolation.test.js): /sys/fs/cgroup/memory.max does NOT
 * exist (the service sees the root cgroup mount); /proc/<pid>/cgroup reads `0::/system.slice/gatetest-web.service`; the
 * limit is at /sys/fs/cgroup/system.slice/gatetest-web.service/memory.max.
 */

const fs = require('fs');
const os = require('os');
const v8 = require('v8');
const budget = require('./scan-memory-budget.js');

const MIB = 1024 * 1024;
const LOGGED_KEY = Symbol.for('gatetest.scan-memory-live.logged');

function defaultRead(p) { return fs.readFileSync(p, 'utf8'); }

/** A cgroup limit file's text as MB, or null for "max", the v1 unlimited sentinel, or text that is not a number. */
function limitMb(text) {
  const t = String(text).trim();
  if (!/^\d+$/.test(t)) return null;
  const bytes = Number(t);
  return bytes >= 2 ** 50 ? null : Math.floor(bytes / MIB);
}

/** Directories from `p` up to the root: '/a/b' gives ['/a/b', '/a', '']. */
function chainOf(p) {
  const out = [];
  let cur = p.replace(/\/+$/, '');
  for (;;) {
    out.push(cur);
    if (cur === '') break;
    cur = cur.slice(0, cur.lastIndexOf('/'));
  }
  return out;
}

/**
 * The memory limits of this process's own cgroup. v2: the `0::<path>` line, `memory.max` and `memory.high` of that
 * directory and each parent, the smallest of each. v1: the memory controller's line and `memory.limit_in_bytes`.
 * Falls back to the root file when the path yields nothing (a container whose own root is the limit).
 * @param {{readFile?: (p: string) => string, platform?: string, root?: string, selfFile?: string}} [io]
 * @returns {{maxMb: number|null, highMb: number|null, source: string, path: string|null, eventsFile: string|null}}
 */
function readOwnCgroup({ readFile = defaultRead, platform = process.platform, root = '/sys/fs/cgroup', selfFile = '/proc/self/cgroup' } = {}) {
  if (platform !== 'linux') return { maxMb: null, highMb: null, source: 'not-linux', path: null, eventsFile: null };
  const tryRead = (p) => { try { return readFile(p); } catch { return null; } }; // error-ok: a missing file is an absent limit
  const smallest = (vals) => { const v = vals.filter((n) => typeof n === 'number'); return v.length ? Math.min(...v) : null; };
  let selfText = tryRead(selfFile);
  let v2Path = null;
  let v1Path = null;
  for (const line of String(selfText || '').split('\n')) {
    const m2 = /^0::(.*)$/.exec(line);
    if (m2) v2Path = m2[1] || '/';
    const m1 = /^\d+:([^:]*):(.*)$/.exec(line);
    if (m1 && m1[1].split(',').includes('memory')) v1Path = m1[2] || '/';
  }
  if (v2Path !== null) {
    const dirs = chainOf(v2Path);
    const maxes = dirs.map((d) => limitMb(tryRead(`${root}${d}/memory.max`) ?? 'x'));
    const highs = dirs.map((d) => limitMb(tryRead(`${root}${d}/memory.high`) ?? 'x'));
    const rootMax = limitMb(tryRead(`${root}/memory.max`) ?? 'x');
    const maxMb = smallest([...maxes, rootMax]);
    const highMb = smallest(highs);
    if (maxMb !== null || highMb !== null) return { maxMb, highMb, source: 'cgroup-v2', path: v2Path, eventsFile: `${root}${v2Path === '/' ? '' : v2Path}/memory.events` };
    return { maxMb: null, highMb: null, source: 'cgroup-v2:unlimited-or-unreadable', path: v2Path, eventsFile: `${root}${v2Path === '/' ? '' : v2Path}/memory.events` };
  }
  const v1Dirs = v1Path !== null ? chainOf(v1Path) : [''];
  const v1Limits = v1Dirs.map((d) => limitMb(tryRead(`${root}/memory${d}/memory.limit_in_bytes`) ?? 'x'));
  const v1Max = smallest(v1Limits);
  if (v1Max !== null) return { maxMb: v1Max, highMb: null, source: 'cgroup-v1', path: v1Path, eventsFile: null };
  return { maxMb: null, highMb: null, source: selfText === null ? 'unreadable' : 'unlimited-or-unreadable', path: v2Path || v1Path, eventsFile: null };
}

/** The kernel's own count of OOM kills in this cgroup (`memory.events` `oom_kill`), or null when it cannot be read. */
function readOomKills(io = {}) {
  const readFile = io.readFile || defaultRead;
  const cg = io.cgroup || readOwnCgroup(io);
  if (!cg.eventsFile) return null;
  try {
    const m = /^oom_kill\s+(\d+)/m.exec(String(readFile(cg.eventsFile)));
    return m ? Number(m[1]) : null;
  } catch { return null; } // error-ok: no counter is "not checked", never a failure
}

// A test seam: tests that go through the dispatcher cannot choose the plan, and the machine's own limits must not decide them.
let planOverride = null;
function setPlanOverrideForTests(fn) { planOverride = typeof fn === 'function' ? fn : null; }

/**
 * The plan for the next child, now. Cheap: a few small file reads and process.memoryUsage().
 * @param {{env?: Record<string,string|undefined>, readFile?: Function, platform?: string, root?: string, selfFile?: string, rssBytes?: number, heapLimitBytes?: number, slots?: number, log?: (m: string) => void}} [io]
 * @returns {{cgroupMaxMb: number|null, cgroupHighMb: number|null, webRssMb: number, webHeapLimitMb: number, childHeapMb: number, concurrent: number, plannedPeakMb: number, slots: number, holds: boolean|'not_checked', unitApplied: boolean|'not_checked', cgroupSource: string}}
 */
function liveMemoryBudget(io = {}) {
  if (planOverride) return planOverride();
  const { env = process.env, log = (m) => console.warn(m) } = io;
  // eslint-disable-next-line global-require
  const slots = io.slots !== undefined ? io.slots : require('./scan-queue-store.js').scanConcurrency(env);
  const cg = readOwnCgroup(io);
  const rssBytes = io.rssBytes !== undefined ? io.rssBytes : process.memoryUsage().rss;
  const webHeapLimitMb = Math.round((io.heapLimitBytes !== undefined ? io.heapLimitBytes : v8.getHeapStatistics().heap_size_limit) / MIB);
  const text = env.GATETEST_ENGINE_WORKER_HEAP_MB;
  const configured = /^[1-9][0-9]*$/.test(String(text || '').trim()) ? Number(String(text).trim()) : budget.ENGINE_WORKER_HEAP_MB_DEFAULT;
  const plan = budget.planChild({ slots, configuredMb: configured, webRssMb: rssBytes / MIB, highMb: cg.highMb, maxMb: cg.maxMb });
  const unitApplied = cg.maxMb === null && cg.highMb === null ? 'not_checked' : cg.maxMb === budget.UNIT_MEMORY_MAX_MB && cg.highMb === budget.UNIT_MEMORY_HIGH_MB;
  const out = {
    cgroupMaxMb: cg.maxMb, cgroupHighMb: cg.highMb, webRssMb: Math.round(rssBytes / MIB), webHeapLimitMb, childHeapMb: plan.childHeapMb,
    concurrent: plan.concurrent, plannedPeakMb: plan.plannedPeakMb, slots, holds: plan.holds, unitApplied, cgroupSource: cg.source,
  };
  // Say it once per distinct situation, not on every scan.
  const key = `${out.holds}:${out.childHeapMb}:${out.concurrent}:${out.unitApplied}`;
  if (out.holds !== true && globalThis[LOGGED_KEY] !== key) {
    globalThis[LOGGED_KEY] = key;
    if (out.holds === 'not_checked') {
      log(`[scan-memory] memory limit not checked (${cg.source}): ${out.concurrent} engine child at a time, ${out.childHeapMb} MB heap`);
    } else {
      log(`[scan-memory] the box's limits do not hold the configured budget: cgroup max ${cg.maxMb} MB, high ${cg.highMb} MB, web RSS ${out.webRssMb} MB, ${slots} slot(s); ${out.childHeapMb === 0 ? 'no engine child can be given the minimum heap, scans are deferred (engine:memory-budget)' : `${out.concurrent} engine child(ren) at a time, ${out.childHeapMb} MB heap each, planned peak ${out.plannedPeakMb} MB`}. Apply the unit: sudo bash scripts/deploy/sync-units.sh apply (docs/deploy/PULL-DEPLOY.md, "The unit file").`);
    }
  }
  return out;
}

/** Job directories older than `maxAgeMs`: the age is in the name (`gatetest-job-<epoch ms>-<random>`, and the snapshot spool's `gatetest-spool-…`, snapshot-spool.js), so nothing is stat'ed. */
function staleJobDirs({ dir, now, maxAgeMs }) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; } // error-ok: an unreadable temp dir has nothing to sweep
  return names.filter((name) => {
    const m = /^gatetest-(?:job|spool)-(\d+)-/.exec(name);
    return Boolean(m) && now - Number(m[1]) > maxAgeMs;
  });
}

/**
 * Remove job directories left by a web process that died mid-scan, older than an hour (PrivateTmp also clears them when the
 * unit stops). Each is claimed by an atomic rename first, so two sweepers cannot both remove it and nothing is removed
 * under a name that changed since it was judged.
 */
function sweepOrphanJobDirs({ dir = os.tmpdir(), now = Date.now(), maxAgeMs = 3600000 } = {}) {
  let removed = 0;
  for (const name of staleJobDirs({ dir, now, maxAgeMs })) {
    const claimed = `${dir}/${name}.sweeping-${process.pid}`;
    try { fs.renameSync(`${dir}/${name}`, claimed); } catch { continue; } // error-ok: another sweeper or the owner took it
    try { fs.rmSync(claimed, { recursive: true, force: true }); removed += 1; } catch { /* error-ok: the OS clears the temp dir */ }
  }
  return removed;
}

module.exports = { setPlanOverrideForTests, liveMemoryBudget, readOwnCgroup, readOomKills, sweepOrphanJobDirs, chainOf, limitMb };
