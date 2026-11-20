'use strict';
// Graceful shutdown of the hosted scan worker (website/app/lib/scan-shutdown.js).
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const shutdown = require('../website/app/lib/scan-shutdown');
const worker = require('../website/app/lib/scan-worker');

const fakeStore = (impl) => ({ calls: [], releaseForShutdown(id, sql, opts) { this.calls.push([id, opts.claim]); return impl(id); } });

describe('beginShutdown', () => {
  beforeEach(() => shutdown.resetForTests());

  it('stops claiming, hands every still-running job back with its claim token, and exits', async () => {
    shutdown.track(7, { attempts: 2 });
    const store = fakeStore(() => ({ updated: true, stale: false }));
    let exitCode = null;
    const out = await shutdown.beginShutdown({ sql: () => {}, queueStore: store, graceMs: 0, exit: (c) => { exitCode = c; }, log: () => {} });
    assert.equal(shutdown.isStopping(), true);
    assert.deepEqual(out.released, [7]);
    assert.deepEqual(store.calls, [[7, { attempts: 2 }]]);
    assert.equal(exitCode, 143);
  });

  it('CONTROL — a job that finishes inside the grace window is not released, and nothing exits', async () => {
    const forget = shutdown.track(8, { attempts: 1 });
    setTimeout(forget, 100);
    const store = fakeStore(() => ({ updated: true }));
    let exited = false;
    const out = await shutdown.beginShutdown({ sql: () => {}, queueStore: store, graceMs: 3000, exit: () => { exited = true; }, log: () => {} });
    assert.deepEqual(out.released, []);
    assert.equal(store.calls.length, 0);
    assert.equal(exited, false, 'no scan was handed back, so the framework finishes the shutdown');
  });

  it('a release that fails or is stale is reported as not released, never as released', async () => {
    shutdown.track(1, { attempts: 1 });
    shutdown.track(2, { attempts: 1 });
    const store = fakeStore((id) => { if (id === 1) throw new Error('db down'); return { updated: false, stale: true }; });
    const out = await shutdown.beginShutdown({ sql: () => {}, queueStore: store, graceMs: 0, log: () => {} });
    assert.deepEqual(out.released, []);
    assert.deepEqual(out.failed.sort(), [1, 2]);
  });
});

describe('the tick while shutting down', () => {
  beforeEach(() => shutdown.resetForTests());

  it('claims nothing once the process is stopping', async () => {
    await shutdown.beginShutdown({ sql: () => {}, queueStore: fakeStore(() => ({})), graceMs: 0, log: () => {} });
    const out = await worker.runWorkerTick({ sql: () => { throw new Error('must not touch the db'); }, queueStore: {}, runScan: () => {} });
    assert.equal(out.stopping, true);
    assert.equal(out.claimed, false);
  });

  it('CONTROL — before any SIGTERM the tick proceeds to the store', async () => {
    const queueStore = { reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }), claimNextJob: async () => null };
    const out = await worker.runWorkerTick({ sql: () => {}, queueStore, runScan: () => {} });
    assert.notEqual(out.stopping, true);
    assert.equal(out.idle, true);
  });
});

describe('the unit files and the hook', () => {
  const root = path.join(__dirname, '..');
  for (const f of ['infra/systemd/gatetest-web.service', 'scripts/deploy/systemd/gatetest-web@.service']) {
    it(`${f} sends SIGTERM to every process in the unit and allows a bounded stop`, () => {
      const t = fs.readFileSync(path.join(root, f), 'utf8');
      assert.match(t, /^KillSignal=SIGTERM$/m);
      assert.match(t, /^TimeoutStopSec=30$/m);
      assert.match(t, /^KillMode=control-group$/m, 'next-server gets the SIGTERM and cannot outlive the stop');
    });
  }
  it('instrumentation.ts installs the handler for the node runtime', () => {
    const t = fs.readFileSync(path.join(root, 'website/instrumentation.ts'), 'utf8');
    assert.match(t, /installShutdownHandler/);
  });
});
