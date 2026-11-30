'use strict';

// The one browser launcher (src/core/browser-launcher.js). No real browser needed: a fake
// engine records launches and closes. Measured defect (host CI, 2026-11-14): a real Chromium
// left `.org.chromium.Chromium.*` entries in its temp dir after close.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { launchBrowser, sweepPending, pendingDirs, DIR_PREFIX } = require('../src/core/browser-launcher');

/** An engine whose browser drops a Chromium-style scratch dir into the TMPDIR it was launched with. */
function fakeEngine({ launchDelayMs = 0, closeError = null, launchError = null } = {}) {
  const e = { launches: [], closes: 0, closeFinished: 0, dirs: [] };
  e.launch = async (opts) => {
    if (launchDelayMs) await new Promise((r) => setTimeout(r, launchDelayMs));
    if (launchError) throw launchError;
    const dir = opts.env.TMPDIR;
    e.dirs.push(dir);
    e.launches.push(opts);
    fs.mkdirSync(path.join(dir, '.org.chromium.Chromium.abc123'));
    return {
      async close() { e.closes += 1; await new Promise((r) => setTimeout(r, 20)); e.closeFinished += 1; if (closeError) throw closeError; },
    };
  };
  return e;
}

const parentOf = () => makeTempDir('gt-launcher-parent-');

describe('launchBrowser', () => {
  test('gives the launch a private TMPDIR under the parent, and removes it after an awaited close', async () => {
    const parent = parentOf(); const eng = fakeEngine();
    const b = await launchBrowser(eng, { headless: true }, { tmpParent: parent });
    const dir = eng.dirs[0];
    assert.equal(path.dirname(dir), parent);
    assert.ok(path.basename(dir).startsWith(DIR_PREFIX));
    assert.equal(eng.launches[0].env.TMP, dir);
    assert.equal(eng.launches[0].env.TEMP, dir);
    assert.ok(fs.existsSync(path.join(dir, '.org.chromium.Chromium.abc123')), 'positive control: the browser did leave scratch');
    await b.close();
    assert.equal(eng.closeFinished, 1, 'close was awaited to completion');
    assert.deepEqual(fs.readdirSync(parent), [], 'the private dir and the scratch in it are gone');
  });

  test("Playwright's own temp dirs go into the private dir and are gone when the launch fails; any other mkdtemp is untouched", async () => {
    const parent = parentOf(); const elsewhere = parentOf(); const seen = [];
    const engine = {
      async launch() {
        await new Promise((r) => setImmediate(r));
        for (const name of ['playwright-artifacts-', 'playwright_chromiumdev_profile-', 'gt-other-']) seen.push(await fs.promises.mkdtemp(path.join(elsewhere, name)));
        throw new Error("Executable doesn't exist"); // as Playwright does: both dirs made, then nothing to run
      },
    };
    const outside = fs.promises.mkdtemp(path.join(elsewhere, 'playwright-artifacts-'));
    await assert.rejects(launchBrowser(engine, {}, { tmpParent: parent }), /doesn't exist/);
    assert.ok(seen[0].startsWith(parent) && seen[1].startsWith(parent), seen.join(' '));
    assert.deepEqual(fs.readdirSync(parent), [], 'both went with the private dir');
    assert.deepEqual(fs.readdirSync(elsewhere).sort(), [path.basename(await outside), path.basename(seen[2])].sort(), 'control: a mkdtemp that is not this launch\'s stays where it was asked');
    await fs.promises.rm(await fs.promises.mkdtemp(path.join(elsewhere, 'playwright-artifacts-')), { recursive: true });
  });

  test('control: caller env is kept, headless option passes through', async () => {
    const eng = fakeEngine(); const parent = parentOf();
    const b = await launchBrowser(eng, { headless: true, env: { FOO: 'bar' } }, { tmpParent: parent });
    assert.equal(eng.launches[0].env.FOO, 'bar');
    assert.equal(eng.launches[0].headless, true);
    await b.close();
  });

  test('close is idempotent: a second close does not close twice', async () => {
    const eng = fakeEngine(); const parent = parentOf();
    const b = await launchBrowser(eng, {}, { tmpParent: parent });
    await Promise.all([b.close(), b.close()]);
    await b.close();
    assert.equal(eng.closes, 1);
  });

  test('a close that throws still removes the dir, and the error reaches the caller', async () => {
    const eng = fakeEngine({ closeError: new Error('target crashed') }); const parent = parentOf();
    const b = await launchBrowser(eng, {}, { tmpParent: parent });
    await assert.rejects(b.close(), /target crashed/);
    assert.deepEqual(fs.readdirSync(parent), []);
  });

  test('a launch that throws removes its dir and rethrows', async () => {
    const eng = fakeEngine({ launchError: new Error('no binary') }); const parent = parentOf();
    await assert.rejects(launchBrowser(eng, {}, { tmpParent: parent }), /no binary/);
    assert.deepEqual(fs.readdirSync(parent), []);
  });

  // Real Chromium, 2026-11-30: a timed-out launch rejected, its dir was removed, and Playwright's late profile creation made it again.
  for (const [how, options, failAfterMs] of [['fails', {}, () => 0], ['is abandoned and then fails', { timeout: 10 }, (graceMs) => graceMs + 100]]) {
    test(`a launch that ${how}, whose dir then comes back: tracked for the exit sweep, and removed again after the grace without one`, async () => {
      const launchAndRecreate = async (graceMs) => {
        const parent = parentOf(); let dir;
        const engine = { async launch(o) { dir = o.env.TMPDIR; await new Promise((r) => setTimeout(r, failAfterMs(graceMs))); throw new Error('Timeout 60ms exceeded'); } };
        await assert.rejects(launchBrowser(engine, options, { tmpParent: parent, graceMs }));
        for (let i = 0; i < 200 && fs.existsSync(dir); i++) await new Promise((r) => setTimeout(r, 5));
        assert.ok(!fs.existsSync(dir), 'removed at once');
        fs.mkdirSync(path.join(dir, 'late-profile'), { recursive: true });
        return dir;
      };
      const swept = await launchAndRecreate(600);
      assert.ok(pendingDirs().includes(swept), 'still tracked');
      sweepPending();
      assert.ok(!fs.existsSync(swept));
      const dir = await launchAndRecreate(50);
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual([fs.existsSync(dir), pendingDirs().includes(dir)], [false, false]);
    });
  }

  test('an abandoned launch (deadline passed) is closed when it eventually resolves, and its dir removed', async () => {
    const eng = fakeEngine({ launchDelayMs: 150 }); const parent = parentOf();
    await assert.rejects(launchBrowser(eng, { timeout: 20 }, { tmpParent: parent, graceMs: 0 }), /did not finish in 20 ms/);
    assert.equal(eng.closes, 0, 'not landed yet');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(eng.launches.length, 1, 'the slow launch did land');
    assert.equal(eng.closes, 1, 'and was closed');
    assert.equal(eng.closeFinished, 1);
    assert.deepEqual(fs.readdirSync(parent), []);
  });

  test('an abandoned launch that later fails still has its dir removed', async () => {
    const eng = fakeEngine({ launchDelayMs: 100, launchError: new Error('late failure') }); const parent = parentOf();
    await assert.rejects(launchBrowser(eng, { timeout: 10 }, { tmpParent: parent, graceMs: 0 }), /did not finish/);
    assert.equal(fs.readdirSync(parent).length, 1, 'kept while the late launch is still running');
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(fs.readdirSync(parent), []);
  });

  test('control: a launch inside its deadline is not abandoned', async () => {
    const eng = fakeEngine({ launchDelayMs: 10 }); const parent = parentOf();
    const b = await launchBrowser(eng, { timeout: 5000 }, { tmpParent: parent });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(eng.closes, 0);
    await b.close();
    assert.equal(eng.closes, 1);
  });

  test('a browser object with no close function still gets its dir removed', async () => {
    const parent = parentOf();
    const eng = { async launch(o) { fs.writeFileSync(path.join(o.env.TMPDIR, 'x'), '1'); return {}; } };
    const b = await launchBrowser(eng, {}, { tmpParent: parent });
    await b.close();
    assert.deepEqual(fs.readdirSync(parent), []);
  });
});

describe('removal that fails, and the exit sweep', () => {
  const failingFsp = (failures) => {
    let calls = 0;
    return { calls: () => calls, mkdtemp: fs.promises.mkdtemp, rm: async (d, o) => { calls += 1; if (calls <= failures) throw new Error('EBUSY'); return fs.promises.rm(d, o); } };
  };

  test('an rm that always fails leaves the dir pending; the synchronous exit sweep removes it', async () => {
    const parent = parentOf(); const eng = fakeEngine(); const fsp = failingFsp(Infinity);
    const b = await launchBrowser(eng, {}, { tmpParent: parent, fsp });
    await b.close();
    const dir = eng.dirs[0];
    assert.ok(fs.existsSync(dir), 'positive control: the failed removal left it');
    assert.ok(pendingDirs().includes(dir), 'and it is still pending');
    const ret = sweepPending();
    assert.equal(ret, undefined, 'synchronous: nothing to await');
    assert.ok(!fs.existsSync(dir), 'removed by the sweep');
    assert.ok(!pendingDirs().includes(dir));
  });

  test('rm is asked to retry (fs.rm backs off linearly: 6 retries x 100 ms is up to 2.1 s); a removal that lands after its retries is not pending', async () => {
    const parent = parentOf(); const eng = fakeEngine(); const seen = [];
    const fsp = { mkdtemp: fs.promises.mkdtemp, rm: async (d, o) => { seen.push(o); return fs.promises.rm(d, o); } };
    const b = await launchBrowser(eng, {}, { tmpParent: parent, fsp });
    await b.close();
    assert.equal(seen[0].maxRetries, 6);
    assert.equal(seen[0].retryDelay, 100);
    assert.ok(!pendingDirs().includes(eng.dirs[0]));
    assert.deepEqual(fs.readdirSync(parent), []);
  });

  test('an rm that succeeds first time is removed and not pending', async () => {
    const parent = parentOf(); const eng = fakeEngine();
    const b = await launchBrowser(eng, {}, { tmpParent: parent });
    await b.close();
    assert.ok(!pendingDirs().includes(eng.dirs[0]));
    assert.deepEqual(fs.readdirSync(parent), []);
  });
});

describe('the bounded wait for disconnection', () => {
  function timerStub() {
    const t = { set: [], cleared: [], fire: null };
    t.setTimeout = (fn, ms) => { t.set.push(ms); t.fire = fn; return 1; };
    t.clearTimeout = (h) => { t.cleared.push(h); };
    return t;
  }
  const engineWith = (browser) => ({ async launch(o) { fs.writeFileSync(path.join(o.env.TMPDIR, 'x'), '1'); return browser; } });

  test('a browser still connected after close(): waits up to the bound, then removes anyway on timeout', async () => {
    const parent = parentOf(); const timers = timerStub();
    const browser = { isConnected: () => true, once() {}, async close() {} };
    const b = await launchBrowser(engineWith(browser), {}, { tmpParent: parent, timers, disconnectMs: 1234 });
    const closing = b.close();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(timers.set, [1234], 'bounded by the stated number');
    assert.equal(fs.readdirSync(parent).length, 1, 'not removed while waiting');
    timers.fire();
    await closing;
    assert.deepEqual(fs.readdirSync(parent), [], 'removed after the bound');
  });

  test('control: the disconnected event ends the wait early and clears the timer', async () => {
    const parent = parentOf(); const timers = timerStub(); let onDisc;
    const browser = { isConnected: () => true, once: (_e, fn) => { onDisc = fn; }, async close() {} };
    const b = await launchBrowser(engineWith(browser), {}, { tmpParent: parent, timers });
    const closing = b.close();
    await new Promise((r) => setImmediate(r));
    onDisc();
    await closing;
    assert.equal(timers.cleared.length, 1);
    assert.deepEqual(fs.readdirSync(parent), []);
  });

  test('timeout path: the disconnected listener is removed (count back to zero)', async () => {
    const parent = parentOf(); const timers = timerStub(); const listeners = new Set();
    const browser = {
      isConnected: () => true,
      once: (_e, fn) => listeners.add(fn),
      off: (_e, fn) => listeners.delete(fn),
      async close() {},
    };
    const b = await launchBrowser(engineWith(browser), {}, { tmpParent: parent, timers });
    const closing = b.close();
    await new Promise((r) => setImmediate(r));
    assert.equal(listeners.size, 1, 'positive control: a listener is attached while waiting');
    timers.fire();
    await closing;
    assert.equal(listeners.size, 0);
  });

  test('timeout path: removeListener is used when the object has no off; neither is fine', async () => {
    for (const shape of ['removeListener', 'neither']) {
      const parent = parentOf(); const timers = timerStub(); const listeners = new Set();
      const browser = { isConnected: () => true, once: (_e, fn) => listeners.add(fn), async close() {} };
      if (shape === 'removeListener') browser.removeListener = (_e, fn) => listeners.delete(fn);
      const b = await launchBrowser(engineWith(browser), {}, { tmpParent: parent, timers });
      const closing = b.close();
      await new Promise((r) => setImmediate(r));
      timers.fire();
      await closing;
      assert.equal(listeners.size, shape === 'removeListener' ? 0 : 1, shape);
      assert.deepEqual(fs.readdirSync(parent), [], shape);
    }
  });

  test('a once() that throws: the dir is still removed and the ORIGINAL close error propagates', async () => {
    const parent = parentOf(); const timers = timerStub();
    const browser = { isConnected: () => true, once() { throw new Error('once exploded'); }, async close() { throw new Error('close failed first'); } };
    const b = await launchBrowser(engineWith(browser), {}, { tmpParent: parent, timers });
    await assert.rejects(b.close(), /close failed first/);
    assert.deepEqual(fs.readdirSync(parent), []);
    assert.deepEqual(timers.cleared.length, 1, 'the bound timer is cleared too');
  });

  test('control: a once() that throws after a clean close does not fail the close', async () => {
    const parent = parentOf(); const timers = timerStub();
    const browser = { isConnected: () => true, once() { throw new Error('once exploded'); }, async close() {} };
    const b = await launchBrowser(engineWith(browser), {}, { tmpParent: parent, timers });
    await b.close();
    assert.deepEqual(fs.readdirSync(parent), []);
  });

  test('control: a browser already disconnected sets no timer', async () => {
    const parent = parentOf(); const timers = timerStub();
    const browser = { isConnected: () => false, once() {}, async close() {} };
    const b = await launchBrowser(engineWith(browser), {}, { tmpParent: parent, timers });
    await b.close();
    assert.deepEqual(timers.set, []);
  });
});

describe('one launcher', () => {
  const srcRoot = path.join(__dirname, '..', 'src');
  function jsFiles(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? jsFiles(path.join(dir, d.name)) : /\.(js|cjs|mjs)$/.test(d.name) ? [path.join(dir, d.name)] : []));
  }

  test('control: the scan finds the launcher itself calling .launch(', () => {
    const hits = jsFiles(srcRoot).filter((f) => /\.launch\(/.test(fs.readFileSync(f, 'utf8')));
    assert.ok(hits.some((f) => f.endsWith('browser-launcher.js')));
  });

  test('no other file under src/ launches a browser', () => {
    const hits = jsFiles(srcRoot)
      .filter((f) => !f.endsWith(path.join('core', 'browser-launcher.js')))
      .filter((f) => /\b(?:chromium|firefox|webkit|\w+\[\w+\])\.launch\(|\bplaywright\.\w+\.launch\(/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(srcRoot, f));
    assert.deepEqual(hits, [], 'launch through src/core/browser-launcher.js');
  });
});
