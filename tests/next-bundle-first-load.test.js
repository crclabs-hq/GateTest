'use strict';
// Nyilo (App Router, next 15) false positives: a dev build judged as production, every route summed as one
// bundle, and Pages Router fallbacks judged on an App Router app. Control pairs: each rule still fires on a
// genuinely heavy prod route / a Pages app whose /_app is heavy, and stays quiet on Nyilo's shapes.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { makeTempDir } = require('./helpers/tmp-dir');
const BundleSize = require('../src/modules/bundle-size');
const Performance = require('../src/modules/performance');
const { nextFirstLoad } = require('../src/core/next-build');

const KB = 1024;
function put(root, rel, bytes) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof bytes === 'number' ? crypto.randomBytes(bytes) : bytes);
}
const json = (root, rel, v) => put(root, rel, JSON.stringify(v));

// A realistic App Router prod build: 40 routes sharing 100 KB, each with a 2 KB page chunk (sum > 500 KB raw).
function appProd(root, { heavyKB = 0, extraShared = [] } = {}) {
  put(root, '.next/BUILD_ID', 'abc123');
  put(root, 'public/x.txt', 'x');
  const shared = ['static/chunks/webpack.js', 'static/chunks/main-app.js', 'static/chunks/framework.js'];
  put(root, shared[0], 2 * KB); put(root, shared[1], 20 * KB); put(root, shared[2], 80 * KB);
  put(root, '.next/' + shared[0], 2 * KB); put(root, '.next/' + shared[1], 20 * KB); put(root, '.next/' + shared[2], 80 * KB);
  const pages = { '/layout': shared };
  for (let i = 0; i < 40; i++) {
    const f = `static/chunks/app/r${i}/page.js`;
    put(root, '.next/' + f, 12 * KB);
    pages[`/r${i}/page`] = [f];
  }
  if (heavyKB) {
    put(root, '.next/static/chunks/app/builder/page.js', heavyKB * KB);
    pages['/builder/page'] = ['static/chunks/app/builder/page.js'];
  }
  json(root, '.next/app-build-manifest.json', { pages });
  json(root, '.next/build-manifest.json', { rootMainFiles: shared, pages: { '/_app': ['static/chunks/main.js'], '/_error': ['static/chunks/main.js'] }, polyfillFiles: [] });
  put(root, '.next/static/chunks/main.js', 260 * KB); // Pages-router shell on disk, not served by an App Router app
}
function devBuild(root) {
  put(root, '.next/trace', 'x');
  put(root, '.next/static/chunks/main-app.js', 7000 * KB);
  put(root, '.next/static/chunks/app/page.js', 900 * KB);
  put(root, '.next/static/css/app/layout.css', 400 * KB);
}
function pagesProd(root, appKB) {
  put(root, '.next/BUILD_ID', 'p1');
  put(root, 'pages/index.js', 'x');
  put(root, '.next/static/chunks/framework.js', 40 * KB);
  put(root, '.next/static/chunks/app.js', appKB * KB);
  put(root, '.next/static/chunks/index.js', 5 * KB);
  json(root, '.next/build-manifest.json', { pages: {
    '/_app': ['static/chunks/framework.js', 'static/chunks/app.js'],
    '/': ['static/chunks/framework.js', 'static/chunks/index.js'],
  } });
}

async function runBundle(setup, config = {}) {
  const tmp = makeTempDir('next-bundle-'); setup(tmp);
  const checks = [];
  const result = { checks, addCheck(n, p, d = {}) { checks.push({ name: n, passed: p, ...d }); }, addFix() {} };
  await new BundleSize().run(result, { projectRoot: tmp, ...config });
  return checks;
}
function runPerf(setup) {
  const tmp = makeTempDir('next-perf-'); setup(tmp);
  const checks = [];
  const result = { checks, addCheck(n, p, d = {}) { checks.push({ name: n, passed: p, ...d }); } };
  const mod = new Performance();
  mod._checkBundleSize(tmp, { maxBundleSizeJs: 200 * KB, maxBundleSizeCss: 50 * KB }, {}, result);
  return checks;
}
const blocking = (checks) => checks.filter((c) => c.passed === false && c.severity !== 'warning');

describe('finding 1: a dev build gets no size verdict', () => {
  it('bundleSize: dev build is NOT CHECKED with the reason, no failing check', async () => {
    const checks = await runBundle(devBuild);
    const c = checks.find((k) => k.name === 'bundle-size:dev-build');
    assert.ok(c && c.notChecked === true, 'positive control: the dev branch ran');
    assert.match(c.message, /development build found; run `next build`/);
    assert.deepStrictEqual(blocking(checks), []);
  });
  it('performance: dev build reports bundle-js and bundle-css NOT CHECKED', () => {
    const checks = runPerf(devBuild);
    for (const n of ['perf:bundle-js', 'perf:bundle-css']) {
      const c = checks.find((k) => k.name === n);
      assert.ok(c && c.notChecked === true && c.passed === true, n);
      assert.match(c.message, /development build found; run `next build`/);
    }
  });
  it('control: the same oversized chunks WITH a BUILD_ID are a real verdict', async () => {
    const checks = await runBundle((r) => { devBuild(r); put(r, '.next/BUILD_ID', 'b'); json(r, '.next/app-build-manifest.json', { pages: { '/page': ['static/chunks/main-app.js'] } }); });
    assert.ok(blocking(checks).length > 0);
  });
});

describe('finding 2: judged per route, not summed', () => {
  it('quiet: 40 routes sharing 100 KB, total far over 500 KB raw, no finding in bundleSize or performance', async () => {
    const checks = await runBundle((r) => appProd(r));
    assert.ok(checks.some((k) => k.name === 'bundle-size:within-budget'), 'positive control: the per-route branch ran');
    assert.deepStrictEqual(blocking(checks), []);
    assert.ok(!checks.some((k) => k.name === 'bundle-size:total-error'));
    const perf = runPerf((r) => appProd(r));
    assert.ok(perf.find((k) => k.name === 'perf:bundle-js').passed);
    assert.match(perf.find((k) => k.name === 'perf:bundle-js').message, /gzip/);
  });
  it('first load dedupes the shared chunks (union, not sum)', () => {
    const tmp = makeTempDir('next-union-'); appProd(tmp);
    const out = nextFirstLoad(tmp);
    const r = out.routes.find((x) => x.route === '/r3');
    assert.strictEqual(r.files.length, 4, 'three shared chunks plus the route chunk');
    assert.ok(r.js > 100 * KB && r.js < 125 * KB, `gzip ${r.js}`);
  });
  it('fires: one genuinely heavy route (/builder) over budget', async () => {
    const checks = await runBundle((r) => appProd(r, { heavyKB: 260 }));
    const hit = checks.find((k) => k.name === 'bundle-size:route-error:/builder');
    assert.ok(hit && hit.passed === false, 'heavy route must fire');
    assert.match(hit.message, /gzip/);
    assert.ok(!checks.some((k) => /route-error:\/r\d/.test(k.name)), 'light routes stay quiet');
    const perf = runPerf((r) => appProd(r, { heavyKB: 260 }));
    const p = perf.find((k) => k.name === 'perf:bundle-js');
    assert.strictEqual(p.passed, false);
    assert.match(p.message, /\/builder/);
  });
});

describe('finding 3: Pages Router fallbacks need a pages directory', () => {
  it('quiet: App Router only app does not judge /_app or /_error', async () => {
    const checks = await runBundle((r) => appProd(r));
    assert.ok(!checks.some((k) => /\/_app|\/_error/.test(k.name + (k.message || ''))));
    const tmp = makeTempDir('next-app-'); appProd(tmp);
    const out = nextFirstLoad(tmp);
    assert.ok(!out.routes.some((r) => r.route === '/_app' || r.route === '/_error'));
  });
  it('fires: a Pages app whose /_app really is heavy', async () => {
    const checks = await runBundle((r) => pagesProd(r, 260));
    const hit = checks.find((k) => k.name.startsWith('bundle-size:route-error:'));
    assert.ok(hit, 'heavy pages-router shell must fire');
    assert.match(hit.message, /pages router/);
  });
  it('quiet: a Pages app with a light /_app', async () => {
    const checks = await runBundle((r) => pagesProd(r, 20));
    assert.deepStrictEqual(blocking(checks), []);
    assert.ok(checks.some((k) => k.name === 'bundle-size:within-budget'));
  });
  it('mixed app: pages/ present keeps /_app judged alongside app routes', () => {
    const tmp = makeTempDir('next-mixed-'); appProd(tmp); put(tmp, 'pages/legacy.js', 'x');
    const out = nextFirstLoad(tmp);
    assert.ok(out.routes.some((r) => r.route === '/_app' && r.router === 'pages'));
    assert.ok(out.routes.some((r) => r.router === 'app'));
  });
});

describe('Doctrine 1: an unmeasurable prod build is NOT CHECKED in both modules, never a pass', () => {
  const notAPass = (checks, where) => {
    assert.ok(checks.some((k) => k.notChecked === true), `${where}: a notChecked check`);
    assert.ok(!checks.some((k) => k.notApplicable === true || k.name === 'bundle-size:within-budget'), `${where}: no "no build output" or within-budget`);
    assert.deepStrictEqual(blocking(checks), [], where);
  };
  it('BUILD_ID, no app manifest, shell-only build-manifest, no pages/', async () => {
    const setup = (r) => { put(r, '.next/BUILD_ID', 'x'); put(r, '.next/static/chunks/big.js', 900 * KB); json(r, '.next/build-manifest.json', { pages: { '/_app': [], '/_error': [] }, rootMainFiles: [] }); };
    const b = await runBundle(setup);
    notAPass(b, 'bundleSize');
    assert.match(b.find((k) => k.notChecked).message, /no route manifest readable/);
    notAPass(runPerf(setup), 'performance');
  });
  it('BUILD_ID and no manifest at all', async () => {
    const setup = (r) => { put(r, '.next/BUILD_ID', 'x'); put(r, '.next/static/chunks/big.js', 900 * KB); };
    notAPass(await runBundle(setup), 'bundleSize');
    notAPass(runPerf(setup), 'performance');
  });
  it('manifests present, chunk files missing: names the file, no 0.0 KB pass', async () => {
    const setup = (r) => { put(r, '.next/BUILD_ID', 'x'); json(r, '.next/app-build-manifest.json', { pages: { '/layout': ['static/chunks/a.js'], '/page': ['static/chunks/p.js'] } }); };
    const b = await runBundle(setup);
    notAPass(b, 'bundleSize');
    assert.match(b.find((k) => k.notChecked).message, /static\/chunks\/a\.js/);
    const p = runPerf(setup);
    notAPass(p, 'performance');
    assert.ok(!p.some((k) => k.name === 'perf:bundle-js' && k.passed && !k.notChecked));
  });
  it('control: one route unreadable, the rest still judged (heavy one still fires)', async () => {
    const setup = (r) => { appProd(r, { heavyKB: 260 }); json(r, '.next/app-build-manifest.json', { pages: { ...JSON.parse(fs.readFileSync(path.join(r, '.next/app-build-manifest.json'), 'utf-8')).pages, '/ghost/page': ['static/chunks/ghost.js'] } }); };
    const b = await runBundle(setup);
    assert.ok(b.some((k) => k.name === 'bundle-size:route-error:/builder'));
    assert.ok(b.some((k) => k.notChecked && /ghost\.js/.test(k.message)));
  });
});
