'use strict';

// Control pairs against a REAL local server and a real browser. The rule:
//   a site that is DOWN or erroring is a finding (as before this work);
//   NOT CHECKED is for being refused by bot protection (429, or a 403/503 that
//   carries a challenge signal, or an interstitial title on a 4xx/5xx), and for
//   having no URL / no browser;
//   a 200 whose title merely reads "Access Denied Policy" is judged normally.
// When no browser can launch here the browser cases are skipped, loudly: that is
// "not checked", never a pass.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const Module = require('node:module');
const { makeTempDir } = require('./helpers/tmp-dir');

const { accessBlock } = require('../src/modules/live-access');
const RuntimeErrorsModule = require('../src/modules/runtime-errors');
const ExplorerModule = require('../src/modules/explorer');
const ChaosModule = require('../src/modules/chaos');
const MobileRenderingModule = require('../src/modules/mobile-rendering');
const PerformanceBudgetModule = require('../src/modules/performance-budget');
const VisualRegressionModule = require('../src/modules/visual-regression');
const ConsoleErrorsModule = require('../src/modules/console-errors');
const DesignSystemComplianceModule = require('../src/modules/design-system-compliance');

const PAGE = (title) => `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><p>hello world, this is a page.</p></body></html>`;

const SCENARIOS = {
  ok: (res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE('Home')); },
  error500: (res) => { res.writeHead(500, { 'content-type': 'text/html' }); res.end(PAGE('Server Error')); },
  limited429: (res) => { res.writeHead(429, { 'content-type': 'text/html' }); res.end(PAGE('Too Many Requests')); },
  challenge403: (res) => { res.writeHead(403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }); res.end(PAGE('Just a moment...')); },
  plain403: (res) => { res.writeHead(403, { 'content-type': 'text/html' }); res.end(PAGE('Forbidden')); },
  denied200: (res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE('Access Denied Policy - Our Docs')); },
};

const servers = [];
function serve(name) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => SCENARIOS[name](res));
    servers.push(s);
    s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}/`));
  });
}
async function refusedUrl() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${s.address().port}/`;
  await new Promise((r) => s.close(r));
  return url;
}

let browser = null;
let playwright = null;
let skipReason = null;
const realLoad = Module._load;

before(async () => {
  try {
    playwright = require(require.resolve('playwright', { paths: [path.join(__dirname, '..', 'website'), __dirname] }));
    browser = await playwright.chromium.launch({ headless: true, timeout: 15000 });
  } catch (err) {
    skipReason = `no browser can launch here (${String(err.message).split('\n')[0]}); NOT CHECKED`;
    return;
  }
  Module._load = function (request, ...rest) { return request === 'playwright' ? playwright : realLoad.call(this, request, ...rest); };
});
after(async () => {
  Module._load = realLoad;
  if (browser) await browser.close();
  for (const s of servers) s.close();
});

const rec = () => ({ checks: [], addCheck(name, passed, meta) { this.checks.push({ name, passed, ...(meta || {}) }); } });
const nc = (r) => r.checks.filter((c) => c.notChecked === true);
const findings = (r) => r.checks.filter((c) => c.passed === false && !c.notChecked);

// ── the one definition, against real response headers ────────────────────

async function realHead(name) {
  const url = await serve(name);
  const res = await fetch(url);
  const title = (/<title>([^<]*)<\/title>/.exec(await res.text()) || [])[1];
  return { status: res.status, headers: Object.fromEntries(res.headers), title };
}

test('accessBlock on real responses: 429 and a challenge-signalled 403 are refusals; everything else is not', async () => {
  assert.ok(accessBlock(await realHead('limited429')));
  assert.ok(accessBlock(await realHead('challenge403')));
  assert.equal(accessBlock(await realHead('plain403')), null, 'a plain 403 is a finding, as before');
  assert.equal(accessBlock(await realHead('error500')), null);
  assert.equal(accessBlock(await realHead('ok')), null);
  assert.equal(accessBlock(await realHead('denied200')), null, 'a 2xx titled "Access Denied Policy" is a normal page');
});

test('accessBlock: an interstitial title counts on a 4xx/5xx only, never on a 2xx', () => {
  assert.ok(accessBlock({ status: 503, headers: {}, title: 'Attention Required! | Cloudflare' }));
  assert.ok(accessBlock({ status: 403, headers: {}, title: 'Access denied' }));
  assert.equal(accessBlock({ status: 200, headers: {}, title: 'Access denied' }), null);
  assert.equal(accessBlock({ status: 200, headers: {}, title: 'Just a moment...' }), null);
});

// ── runtimeErrors ────────────────────────────────────────────────────────

async function runtime(url) {
  const m = new RuntimeErrorsModule();
  const r = rec();
  const cap = await m._captureRuntime(browser, url, { memoryCheckMs: 0, timeoutMs: 8000 });
  m._reportCaptured(r, cap, url);
  return r;
}

test('runtimeErrors against a real server', { timeout: 50000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const down = await runtime(await refusedUrl());
  assert.equal(nc(down).length, 0, 'refused is a finding');
  assert.ok(down.checks.some((c) => c.name === 'runtime-errors:navigation' && c.passed === false && c.severity === 'error'));

  const e500 = await runtime(await serve('error500'));
  assert.equal(nc(e500).length, 0);
  assert.ok(e500.checks.some((c) => c.name === 'runtime-errors:initial-status' && c.passed === false));

  const plain = await runtime(await serve('plain403'));
  assert.equal(nc(plain).length, 0, 'a plain 403 stays a finding');
  assert.ok(plain.checks.some((c) => c.name === 'runtime-errors:initial-status' && c.passed === false));

  assert.equal(nc(await runtime(await serve('limited429'))).length, 1, '429 is NOT CHECKED');
  assert.equal(nc(await runtime(await serve('challenge403'))).length, 1, '403 + cf-mitigated is NOT CHECKED');

  const denied = await runtime(await serve('denied200'));
  assert.equal(nc(denied).length, 0, 'a 200 titled Access Denied is judged normally');
  assert.ok(denied.checks.some((c) => c.name === 'runtime-errors:summary'));
});

// ── explorer (run(): the start page is the whole story) ──────────────────

async function explore(url) {
  const r = rec();
  const cfg = {
    getModuleConfig: () => ({ url, maxPages: 1, timeout: 8000, viewports: [{ width: 800, height: 600, name: 'desktop' }] }),
    get: () => undefined,
    projectRoot: makeTempDir('gt-nc-srv-explorer-'),
  };
  await new ExplorerModule().run(r, cfg);
  return r;
}

test('explorer against a real server', { timeout: 55000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  for (const [label, url] of [['500', await serve('error500')], ['plain 403', await serve('plain403')], ['refused', await refusedUrl()]]) {
    const r = await explore(url);
    assert.equal(nc(r).length, 0, `${label} is a finding, not a skip`);
    assert.ok(findings(r).some((c) => /explorer:desktop:(http-error|page-error)/.test(c.name)), `${label}: ${r.checks.map((c) => c.name)}`);
  }
  assert.equal(nc(await explore(await serve('limited429'))).length, 1);
  assert.equal(nc(await explore(await serve('challenge403'))).length, 1);
  const denied = await explore(await serve('denied200'));
  assert.equal(nc(denied).length, 0);
  assert.equal(findings(denied).filter((c) => /http-error|page-error/.test(c.name)).length, 0);
});

// ── chaos preflight ──────────────────────────────────────────────────────

test('chaos._preflight against a real server: only a refusal returns a reason', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const m = new ChaosModule();
  assert.ok(await m._preflight(browser, await serve('limited429')));
  assert.ok(await m._preflight(browser, await serve('challenge403')));
  for (const name of ['error500', 'plain403', 'denied200', 'ok']) {
    assert.equal(await m._preflight(browser, await serve(name)), null, name);
  }
  assert.equal(await m._preflight(browser, await refusedUrl()), null, 'refused: the chaos tests report it as before');
});

// ── mobileRendering ──────────────────────────────────────────────────────

async function mobile(url) {
  const m = new MobileRenderingModule();
  const stats = { overflow: [], clipped: [], tinyText: [], exempted: [], pageErrors: [], refused: [], pagesChecked: 0 };
  await m._checkOne({ browser, baseUrl: url, route: '', viewport: { name: 'iphone', width: 390, height: 844 }, minFontPx: 1, waitMs: 0, timeout: 8000, stats });
  const r = rec();
  m._report(r, stats, url);
  return r;
}

test('mobileRendering against a real server', { timeout: 50000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const down = await mobile(await refusedUrl());
  assert.equal(nc(down).length, 0);
  assert.ok(down.checks.some((c) => c.name === 'mobile-rendering:page-errors' && c.passed === false), 'refused keeps its page-errors warning');
  for (const name of ['error500', 'plain403', 'denied200']) {
    const r = await mobile(await serve(name));
    assert.equal(nc(r).length, 0, `${name} is measured as before`);
    assert.ok(r.checks.some((c) => c.name === 'mobile-rendering:summary'));
  }
  assert.equal(nc(await mobile(await serve('limited429'))).length, 1);
  assert.equal(nc(await mobile(await serve('challenge403'))).length, 1);
});

// ── performanceBudget ────────────────────────────────────────────────────

async function perf(url) {
  const m = new PerformanceBudgetModule();
  const r = rec();
  const budgets = { ttfbMs: 1e9, lcpMs: 1e9, clsScore: 1e9, pageWeightBytes: 1e12 };
  await m._checkRoute({ browser, baseUrl: url, route: '', runs: 1, budgets, timeout: 8000, result: r });
  return r;
}

test('performanceBudget against a real server', { timeout: 55000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const down = await perf(await refusedUrl());
  assert.equal(nc(down).length, 0);
  assert.ok(down.checks.some((c) => c.passed === false && c.severity === 'warning' && /Could not measure/.test(c.message)));
  for (const name of ['error500', 'plain403', 'denied200']) {
    assert.equal(nc(await perf(await serve(name))).length, 0, name);
  }
  assert.equal(nc(await perf(await serve('limited429'))).length, 1);
  assert.equal(nc(await perf(await serve('challenge403'))).length, 1);
});

// ── visualRegression ─────────────────────────────────────────────────────

test('visualRegression._captureScreenshot against a real server: only a refusal is flagged refused', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const m = new VisualRegressionModule();
  const shoot = (url) => m._captureScreenshot(browser, url, '', { name: 'd', width: 800, height: 600 }, 0, [], false);
  for (const name of ['limited429', 'challenge403']) {
    await assert.rejects(shoot(await serve(name)), (err) => err.refused === true, name);
  }
  for (const name of ['error500', 'plain403', 'denied200']) {
    assert.ok(Buffer.isBuffer(await shoot(await serve(name))), `${name} is screenshotted as before`);
  }
  await assert.rejects(shoot(await refusedUrl()), (err) => err.refused !== true, 'refused stays a capture failure (a warning)');
});

// ── consoleErrors and designSystemCompliance (pages-visited families) ────

test('consoleErrors and designSystemCompliance against a real server', { timeout: 50000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const ce = new ConsoleErrorsModule();
  const ds = new DesignSystemComplianceModule();
  for (const name of ['limited429', 'challenge403']) {
    const url = await serve(name);
    assert.equal((await ce._crawl(browser, url, { maxPages: 1, timeout: 8000, waitMs: 0 })).pagesVisited, 0, `${name} refused`);
    assert.equal((await ds._crawl(browser, url, { maxPages: 1, timeout: 8000 })).pagesVisited, 0, `${name} refused`);
  }
  const url = await serve('denied200');
  assert.equal((await ce._crawl(browser, url, { maxPages: 1, timeout: 8000, waitMs: 0 })).pagesVisited, 1, '200 "Access Denied" is judged normally');
  assert.equal((await ds._crawl(browser, url, { maxPages: 1, timeout: 8000 })).pagesVisited, 1);
});
