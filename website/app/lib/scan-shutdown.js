'use strict';
/**
 * Graceful shutdown for the hosted scan worker.
 *
 * Hosted scans run inside the web process's tick request, so a deploy restart
 * (SIGTERM) used to kill a scan mid-run and leave its row `running` until
 * reclaimStuck found it ten minutes later. On SIGTERM this module:
 *   1. stops the worker claiming new jobs (isStopping(), checked by the tick);
 *   2. waits up to graceMs (default 10 s) for in-flight scans that are about
 *      to finish;
 *   3. hands every scan still running back to the queue through
 *      queueStore.releaseForShutdown (queued, due now, slot freed, attempt not
 *      consumed) and then exits, so the old run can never write a late result
 *      against the token the next claim reuses.
 * With nothing in flight it does not exit; the framework's own SIGTERM handler
 * finishes the remaining HTTP requests.
 *
 * The registry below is bookkeeping of this process's own running scans (what
 * to hand back when THIS process dies), not shared request state.
 *
 * ONE registry per process, on globalThis (2026-11-19). Next bundles
 * instrumentation.ts (which installs the SIGTERM handler) separately from the
 * route handlers (whose tick calls track()), and each bundle carries its own
 * copy of this module. With module-level state the handler read an empty map,
 * released nothing, and the process waited on the tick request until systemd
 * killed it: every restart orphaned the running scans for STUCK_RUNNING_MINUTES.
 * Every copy now reads and writes the same object under one Symbol.for key.
 */

const DEFAULT_GRACE_MS = 10_000;
const POLL_MS = 250;
const STATE_KEY = Symbol.for('gatetest.scan-shutdown.state');

function state() {
  if (!globalThis[STATE_KEY]) {
    // job id -> claim token ({attempts}); stopping: SIGTERM seen; installed: handler registered
    globalThis[STATE_KEY] = { inFlight: new Map(), stopping: false, installed: false };
  }
  return globalThis[STATE_KEY];
}

function isStopping() { return state().stopping; }

/** Record a running scan; returns the function that forgets it. */
function track(jobId, claim) {
  const { inFlight } = state();
  inFlight.set(jobId, claim);
  return () => { inFlight.delete(jobId); };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/**
 * @param {{sql:Function, queueStore:object, graceMs?:number, exit?:(code:number)=>void,
 *          log?:(m:string)=>void}} args
 * @returns {Promise<{released:number[], failed:number[], waitedMs:number}>}
 */
async function beginShutdown({ sql, queueStore, graceMs = DEFAULT_GRACE_MS, exit, log }) {
  const st = state();
  const { inFlight } = st;
  // A second SIGTERM (npm forwards one on top of systemd's own) must not release the same rows
  // again and log them as "not released": the first shutdown owns them.
  if (st.stopping) return { released: [], failed: [], waitedMs: 0, repeated: true };
  st.stopping = true;
  const say = log || ((m) => console.warn(`[scan-shutdown] ${m}`));
  const started = Date.now();
  while (inFlight.size > 0 && Date.now() - started < graceMs) await sleep(POLL_MS);
  const waitedMs = Date.now() - started;
  const released = [];
  const failed = [];
  for (const [id, claim] of [...inFlight.entries()]) {
    try {
      const out = await queueStore.releaseForShutdown(id, sql, { claim });
      (out && out.updated ? released : failed).push(id);
    } catch (err) { // error-ok — the row falls back to reclaimStuck; reported below
      failed.push(id);
      say(`release of job ${id} failed: ${err && err.message ? err.message : err}`);
    }
  }
  if (released.length || failed.length) {
    say(`SIGTERM: handed back ${released.length} running scan(s) to the queue, ${failed.length} not released (reclaim will recover them)`);
  }
  if ((released.length || failed.length) && typeof exit === 'function') exit(143);
  return { released, failed, waitedMs };
}

/** Register the SIGTERM handler once. `load` resolves {sql, queueStore}. */
function installShutdownHandler(load, opts = {}) {
  const st = state();
  if (st.installed) return false;
  st.installed = true;
  process.on('SIGTERM', () => {
    Promise.resolve()
      .then(load)
      .then(({ sql, queueStore }) => beginShutdown({ sql, queueStore, exit: opts.exit || ((c) => process.exit(c)), ...opts }))
      .catch((err) => { // error-ok — never block the framework's own shutdown
        console.error('[scan-shutdown] failed:', err && err.message ? err.message : err);
        // Without a store the scans cannot be handed back (reclaim recovers them), but the process
        // must still exit: Next's own cleanup would wait on the scan request until SIGKILL.
        const st2 = state();
        st2.stopping = true;
        if (st2.inFlight.size > 0) {
          console.error(`[scan-shutdown] SIGTERM: ${st2.inFlight.size} running scan(s) not released (no store); exiting, reclaim will recover them`);
          (opts.exit || ((c) => process.exit(c)))(143);
        }
      });
  });
  return true;
}

/** Test seam: forget all state. */
function resetForTests() { const st = state(); st.inFlight.clear(); st.stopping = false; st.installed = false; }

module.exports = { track, isStopping, beginShutdown, installShutdownHandler, resetForTests, DEFAULT_GRACE_MS };
