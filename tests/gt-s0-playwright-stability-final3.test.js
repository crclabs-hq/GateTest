'use strict';

/** GT-S.0 control-pair tests: playwright-stability wired into console-errors, cross-browser, design-system-compliance. */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ConsoleErrorsModule = require('../src/modules/console-errors');
const CrossBrowserModule = require('../src/modules/cross-browser');
const DesignSystemComplianceModule = require('../src/modules/design-system-compliance');

const ROOT = path.resolve(__dirname, '..');
const URL = 'http://127.0.0.1:4123/';
const SKIP = { launched: false, skipReason: 'none' };
const CLEAN_STYLES = {
  colors: { 'rgb(0, 0, 0)': 1 }, fontSizes: { '16px': 1 },
  fontFamilies: { Inter: 1 }, radii: { '4px': 1 }, spacingValues: { '8px': 1 },
};

const makeRec = () => ({ checks: [], addCheck(name, passed, meta) { this.checks.push({ name, passed, ...(meta || {}) }); } });
const hasCheck = (rec, name, extra = {}) => rec.checks.some((c) => c.name === name && Object.entries(extra).every(([k, v]) => c[k] === v));

function makeFakePage(overrides = {}) {
  const listeners = new Map();
  let routeHandler = null;
  const gotoOpts = [];
  const page = {
    on(ev, fn) { listeners.set(ev, [...(listeners.get(ev) || []), fn]); },
    removeListener(ev, fn) { listeners.set(ev, (listeners.get(ev) || []).filter((h) => h !== fn)); },
    emit(ev, payload) { for (const fn of listeners.get(ev) || []) fn(payload); },
    route: async (_p, h) => { routeHandler = h; },
    goto: async (url, opts) => {
      gotoOpts.push({ url, opts });
      return overrides.goto ? overrides.goto(page, url, opts) : { status: () => 200, headers: () => ({}) };
    },
    title: overrides.title || (async () => 'Clean App'),
    waitForTimeout: overrides.waitForTimeout || (async () => {}),
    evaluate: overrides.evaluate || (async (_fn, arg) => (typeof arg === 'string' ? [] : CLEAN_STYLES)),
    screenshot: overrides.screenshot || (async () => Buffer.from('png')),
  };
  return { page, getRouteHandler: () => routeHandler, gotoOpts };
}

const makeBrowser = (page, onClose = () => {}) => ({
  newContext: async () => ({ newPage: async () => page, close: async () => { onClose(); } }),
});

const makePw = (page, onCtxClose = () => {}, onBrowserClose = () => {}) => ({
  chromium: {
    launch: async () => ({
      version: () => '120.0',
      newContext: async () => ({ newPage: async () => page, close: async () => { onCtxClose(); } }),
      close: async () => { onBrowserClose(); },
    }),
  },
});

const okEng = (over = {}) => ({
  launched: true, version: '120.0', navigationFailure: null, status: 200, refused: null,
  pageErrors: [], consoleErrors: [], screenshotBuffer: Buffer.from('png'), screenshotTimedOut: false, ...over,
});

async function probeStubHandler(handler, url) {
  let action = null;
  const req = { url: () => url, resourceType: () => 'script' };
  await handler({
    request: () => req,
    fulfill: async (resp) => { action = { type: 'fulfill', status: resp.status }; },
    fallback: async () => { action = { type: 'fallback' }; },
    continue: async () => { action = { type: 'continue' }; },
  }, req);
  return action;
}

describe('GT-S.0 final3 positive controls — third-party stubs & domcontentloaded via stableGoto', () => {
  it('installs third-party stubs and uses domcontentloaded across all 3 modules (respecting stubThirdParty: false)', async () => {
    for (const stubThirdParty of [true, false]) {
      const ce = makeFakePage();
      await new ConsoleErrorsModule()._crawl(makeBrowser(ce.page), URL, { maxPages: 1, waitMs: 0, stubThirdParty });
      assert.equal(ce.gotoOpts[0].opts.waitUntil, 'domcontentloaded');
      assert.equal(typeof ce.getRouteHandler() === 'function', stubThirdParty);
      if (stubThirdParty) {
        assert.deepEqual(await probeStubHandler(ce.getRouteHandler(), 'https://www.google-analytics.com/analytics.js'), { type: 'fulfill', status: 200 });
        assert.deepEqual(await probeStubHandler(ce.getRouteHandler(), `${URL}app.js`), { type: 'fallback' });
      }
      const cb = makeFakePage();
      await new CrossBrowserModule()._captureEngine(makePw(cb.page), 'chromium', URL, { stubThirdParty }, false);
      assert.equal(cb.gotoOpts[0].opts.waitUntil, 'domcontentloaded');
      assert.equal(typeof cb.getRouteHandler() === 'function', stubThirdParty);

      const ds = makeFakePage();
      await new DesignSystemComplianceModule()._crawl(makeBrowser(ds.page), URL, { maxPages: 1, stubThirdParty });
      assert.equal(ds.gotoOpts[0].opts.waitUntil, 'domcontentloaded');
      assert.equal(typeof ds.getRouteHandler() === 'function', stubThirdParty);
    }
  });

  it('console-errors rolls back transient attempt-1 errors on retry, keeps real attempt-2 errors, and validates waitMs', async () => {
    const runRetry = async (emitOnAttempt2) => {
      let attempts = 0;
      const waits = [];
      const { page } = makeFakePage({
        waitForTimeout: async (ms) => { waits.push(ms); },
        goto: async (p) => {
          if (++attempts === 1) {
            p.emit('console', { type: () => 'error', text: () => 'transient attempt-1 console noise' });
            p.emit('pageerror', new Error('transient attempt-1 pageerror'));
            p.emit('console', { type: () => 'error', text: () => 'googletagmanager.com/gtag/js blocked' });
            throw new Error('page.goto: net::ERR_CONNECTION_RESET');
          }
          if (emitOnAttempt2) p.emit('console', { type: () => 'error', text: () => 'real attempt-2 failure' });
          return { status: () => 200, headers: () => ({}) };
        },
      });
      const stats = await new ConsoleErrorsModule()._crawl(makeBrowser(page), URL, { maxPages: 1, waitMs: -5, retries: 2, backoffMs: 1 });
      return { attempts, stats, waits };
    };
    const clean = await runRetry(false);
    assert.equal(clean.attempts, 2);
    assert.equal(clean.stats.pagesVisited, 1);
    assert.equal(clean.stats.findings.size, 0);
    assert.equal(clean.stats.noisySuppressed, 0);
    assert.deepEqual(clean.waits, [500], 'negative waitMs must fall back to DEFAULT_WAIT_MS');
    const real = await runRetry(true);
    assert.deepEqual(Array.from(real.stats.findings.values()).map((f) => f.text), ['real attempt-2 failure']);
  });

  it('cross-browser rolls back transient attempt-1 errors on retry and recovers cleanly', async () => {
    let attempts = 0;
    const { page } = makeFakePage({
      goto: async (p) => {
        if (++attempts === 1) {
          p.emit('console', { type: () => 'error', text: () => 'transient reset error' });
          throw new Error('page.goto: net::ERR_CONNECTION_RESET');
        }
        return { status: () => 200, headers: () => ({}) };
      },
    });
    const res = await new CrossBrowserModule()._captureEngine(makePw(page), 'chromium', URL, { retries: 2, backoffMs: 1 }, false);
    assert.equal(attempts, 2);
    assert.equal(res.navigationFailure, null);
    assert.deepEqual(res.consoleErrors, []);
    assert.deepEqual(res.pageErrors, []);
  });
});

describe('GT-S.0 final3 positive controls — bounded withPageTimeout & three-state honesty', () => {
  it('design-system-compliance bounds stalled page.evaluate on start page (NOT CHECKED) and partial page 2+ (warning)', async () => {
    const never = () => new Promise(() => {});
    const mod = new DesignSystemComplianceModule();
    await assert.rejects(() => mod._collectStyles({ evaluate: never }, 100, 40), (e) => e && e.code === 'PAGE_CALL_TIMEOUT');

    let ctxClosed = false;
    const startedAt = Date.now();
    const stats0 = await mod._crawl(makeBrowser(makeFakePage({ evaluate: never }).page, () => { ctxClosed = true; }), URL, { maxPages: 1, timeout: 60 });
    assert.ok(Date.now() - startedAt < 2000 && ctxClosed && stats0.pagesVisited === 0);
    const rec0 = makeRec();
    mod._report(rec0, stats0, URL, {});
    assert.equal(rec0.checks.length, 1);
    assert.ok(hasCheck(rec0, 'designSystemCompliance:not-checked', { passed: false, notChecked: true }));

    let evalCalls = 0;
    const { page: p2 } = makeFakePage({
      evaluate: (_fn, arg) => (typeof arg === 'string' ? Promise.resolve([`${URL}slow`]) : (++evalCalls === 1 ? Promise.resolve(CLEAN_STYLES) : never())),
    });
    const statsPartial = await mod._crawl(makeBrowser(p2), URL, { maxPages: 2, timeout: 60 });
    assert.equal(statsPartial.pagesVisited, 1);
    assert.equal(statsPartial.styleCollectionErrors.length, 1);
    assert.equal(statsPartial.styleCollectionErrors[0].url, `${URL}slow`);
    const recP = makeRec();
    mod._report(recP, statsPartial, URL, {});
    assert.ok(hasCheck(recP, 'design-system-compliance:style-collection-errors', { passed: false, severity: 'warning' }));
  });

  it('cross-browser bounds stalled page.screenshot/page.title and surfaces screenshot timeouts honestly in _report', async () => {
    const never = () => new Promise(() => {});
    let ctxClosed = false;
    let browserClosed = false;
    const startedAt = Date.now();
    const mod = new CrossBrowserModule();
    const res = await mod._captureEngine(makePw(makeFakePage({ title: never, screenshot: never }).page, () => { ctxClosed = true; }, () => { browserClosed = true; }), 'chromium', URL, { timeout: 60 }, false);
    assert.ok(Date.now() - startedAt < 2000 && res.screenshotTimedOut && res.screenshotBuffer === null && ctxClosed && browserClosed);

    const recRefTo = makeRec();
    mod._report(recRefTo, { chromium: okEng({ screenshotTimedOut: true, screenshotBuffer: null }), firefox: okEng(), webkit: SKIP }, URL, {});
    assert.ok(hasCheck(recRefTo, 'cross-browser:screenshot-timeout', { passed: false, severity: 'warning' }));
    assert.ok(hasCheck(recRefTo, 'crossBrowser:not-checked', { passed: false, notChecked: true }));
    assert.equal(hasCheck(recRefTo, 'cross-browser:summary'), false);

    const recPartTo = makeRec();
    mod._report(recPartTo, { chromium: okEng(), firefox: okEng(), webkit: okEng({ screenshotTimedOut: true, screenshotBuffer: null }) }, URL, {});
    assert.ok(hasCheck(recPartTo, 'cross-browser:screenshot-timeout', { passed: false }));
    const sum = recPartTo.checks.find((c) => c.name === 'cross-browser:summary');
    assert.match(sum.message, /2\/3 engine\(s\) tested \(chromium, firefox\)/);
    assert.match(sum.message, /1 screenshot timeout\(s\)/);
  });

  it('cross-browser emits honest NOT CHECKED on bot-challenge/429 (reference or all secondaries) and excludes refused secondary', async () => {
    const mod = new CrossBrowserModule();
    const { page } = makeFakePage({ goto: async () => ({ status: () => 403, headers: () => ({ 'cf-mitigated': 'challenge' }) }), title: async () => 'Just a moment...' });
    const ch = await mod._captureEngine(makePw(page), 'chromium', URL, { timeout: 500 }, false);
    assert.match(ch.refused || '', /bot challenge/i);

    for (const engines of [
      { chromium: ch, firefox: SKIP, webkit: SKIP },
      { chromium: okEng(), firefox: okEng({ refused: 'HTTP 429' }), webkit: SKIP },
      { chromium: okEng({ navigationFailure: 'Timeout exceeded' }), firefox: SKIP, webkit: SKIP },
    ]) {
      const rec = makeRec();
      mod._report(rec, engines, URL, {});
      assert.ok(hasCheck(rec, 'crossBrowser:not-checked', { passed: false, notChecked: true }));
      assert.equal(hasCheck(rec, 'cross-browser:summary'), false);
    }

    const recPart = makeRec();
    mod._report(recPart, { chromium: okEng(), firefox: okEng({ refused: 'HTTP 429' }), webkit: okEng() }, URL, {});
    assert.ok(hasCheck(recPart, 'cross-browser:engines-refused', { passed: false, severity: 'warning' }));
    assert.match(recPart.checks.find((c) => c.name === 'cross-browser:summary').message, /2\/3 engine\(s\) tested \(chromium, webkit\)/);
  });
});

describe('GT-S.0 final3 negative controls — clean pages, error-path cleanup, missing Playwright', () => {
  it('clean pages produce 0 false findings and close context/browser even when newPage throws', async () => {
    let ceClosed = false;
    const ceStats = await new ConsoleErrorsModule()._crawl(makeBrowser(makeFakePage().page, () => { ceClosed = true; }), URL, { maxPages: 1, waitMs: 0 });
    const ceRec = makeRec();
    new ConsoleErrorsModule()._report(ceRec, ceStats, URL);
    assert.ok(ceClosed && ceRec.checks.filter((c) => !c.passed).length === 0);

    let dsClosed = false;
    const dsStats = await new DesignSystemComplianceModule()._crawl(makeBrowser(makeFakePage().page, () => { dsClosed = true; }), URL, { maxPages: 1 });
    const dsRec = makeRec();
    new DesignSystemComplianceModule()._report(dsRec, dsStats, URL, {});
    assert.ok(dsClosed && dsRec.checks.filter((c) => !c.passed).length === 0);

    let errCtxClosed = false;
    let errBrowserClosed = false;
    const errPw = {
      chromium: {
        launch: async () => ({
          version: () => '120.0',
          newContext: async () => ({ newPage: async () => { throw new Error('boom during newPage'); }, close: async () => { errCtxClosed = true; } }),
          close: async () => { errBrowserClosed = true; },
        }),
      },
    };
    await assert.rejects(() => new CrossBrowserModule()._captureEngine(errPw, 'chromium', URL, {}, false), /boom during newPage/);
    assert.ok(errCtxClosed && errBrowserClosed);
  });

  it('missing Playwright emits honest NOT CHECKED (passed: false, notChecked: true) in all 3 modules', async () => {
    const orig = Module._resolveFilename;
    Module._resolveFilename = function (req, ...rest) {
      if (req === 'playwright') {
        const err = new Error(`Cannot find module '${req}'`);
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      }
      return orig.call(this, req, ...rest);
    };
    try {
      const cfg = { getModuleConfig: () => ({ url: 'https://example.com' }), get: () => undefined };
      for (const Mod of [ConsoleErrorsModule, CrossBrowserModule, DesignSystemComplianceModule]) {
        const rec = makeRec();
        await new Mod().run(rec, cfg);
        assert.ok(rec.checks.length === 1 && rec.checks[0].passed === false && rec.checks[0].notChecked === true);
      }
    } finally { Module._resolveFilename = orig; }
  });
});

describe('GT-S.0 final3 static contract — zero raw page.goto and <= 500 lines', () => {
  for (const rel of ['src/modules/console-errors.js', 'src/modules/cross-browser.js', 'src/modules/design-system-compliance.js']) {
    it(`${rel} wires playwright-stability, has zero raw page.goto(, and stays <= 500 lines`, () => {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\.\/core\/playwright-stability['"]\)/);
      assert.match(src, /\bstableGoto\(/);
      assert.match(src, /\binstallThirdPartyStubs\(/);
      assert.match(src, /\bwithPageTimeout\(/);
      assert.doesNotMatch(src, /\bpage\.goto\(/);
      assert.ok(src.split('\n').length <= 500, `${rel} exceeds 500 lines`);
    });
  }
});
