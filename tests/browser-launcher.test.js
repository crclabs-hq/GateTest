'use strict';

// The one browser launcher (src/core/browser-launcher.js). No real browser needed: a fake
// engine records launches and closes. Measured defect (host CI, 2026-11-14): a real Chromium
// left `.org.chromium.Chromium.*` entries in its temp dir after close.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { launchBrowser, DIR_PREFIX } = require('../src/core/browser-launcher');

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
