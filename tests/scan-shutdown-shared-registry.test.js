'use strict';
// A deploy restart must hand running scans back to the queue (website/app/lib/scan-shutdown.js).
// Next bundles instrumentation.ts (which installs the SIGTERM handler) apart from the route handlers
// (whose tick calls track()), so the process holds TWO copies of the module. Measured on the box on
// 2026-11-19: with module-level state the handler saw an empty registry, released nothing, and every
// restart left the running scans `running` for STUCK_RUNNING_MINUTES. Here two copies are loaded the
// way two bundles load them (separate module instances) and must share one registry.
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const MOD = path.resolve(__dirname, '..', 'website', 'app', 'lib', 'scan-shutdown.js');
const KEY = Symbol.for('gatetest.scan-shutdown.state');

function freshCopy(file = MOD) {
  delete require.cache[require.resolve(file)];
  return require(file);
}
function fakeStore() {
  const released = [];
  return { released, releaseForShutdown: async (id, _sql, { claim }) => { released.push([id, claim]); return { updated: true, stale: false }; } };
}

afterEach(() => { delete globalThis[KEY]; delete require.cache[require.resolve(MOD)]; });

describe('scan-shutdown: one registry per process, whatever the bundle', () => {
  it('fires: a job tracked by the route copy is released by the instrumentation copy\'s SIGTERM handler', async () => {
    const routeCopy = freshCopy();
    const instrumentationCopy = freshCopy();
    assert.notStrictEqual(routeCopy, instrumentationCopy, 'two module instances, as in two bundles');
    routeCopy.track(41, { attempts: 1 });
    const store = fakeStore();
    let exitCode = null;
    const out = await instrumentationCopy.beginShutdown({ sql: () => [], queueStore: store, graceMs: 0, exit: (c) => { exitCode = c; }, log: () => {} });
    assert.deepStrictEqual(out.released, [41]);
    assert.deepStrictEqual(store.released, [[41, { attempts: 1 }]], 'released with its own claim token');
    assert.strictEqual(exitCode, 143, 'the process exits after handing the scan back');
    assert.strictEqual(routeCopy.isStopping(), true, 'the route copy stops claiming once SIGTERM was seen');
  });

  it('the handler is installed once per process, not once per copy', () => {
    const a = freshCopy();
    const b = freshCopy();
    const before = process.listenerCount('SIGTERM');
    try {
      assert.strictEqual(a.installShutdownHandler(async () => ({})), true);
      assert.strictEqual(b.installShutdownHandler(async () => ({})), false);
      assert.strictEqual(process.listenerCount('SIGTERM'), before + 1);
    } finally {
      for (const l of process.listeners('SIGTERM').slice(before)) process.removeListener('SIGTERM', l);
    }
  });

  it('control: a finished scan is forgotten in every copy, and nothing is released or exited', async () => {
    const routeCopy = freshCopy();
    const instrumentationCopy = freshCopy();
    const forget = routeCopy.track(42, { attempts: 2 });
    forget();
    const store = fakeStore();
    let exited = false;
    const out = await instrumentationCopy.beginShutdown({ sql: () => [], queueStore: store, graceMs: 0, exit: () => { exited = true; }, log: () => {} });
    assert.deepStrictEqual(out.released, []);
    assert.deepStrictEqual(store.released, []);
    assert.strictEqual(exited, false, 'with nothing in flight the framework finishes its own shutdown');
  });
});
