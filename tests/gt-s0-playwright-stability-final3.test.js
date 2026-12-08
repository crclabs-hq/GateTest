'use strict';

/**
 * GT-S.0 control-pair tests: src/core/playwright-stability.js wired into
 * console-errors.js, cross-browser.js, and design-system-compliance.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ConsoleErrorsModule = require('../src/modules/console-errors');
const CrossBrowserModule = require('../src/modules/cross-browser');
const DesignSystemComplianceModule = require('../src/modules/design-system-compliance');

const ROOT = path.resolve(__dirname, '..');

function makeRecorder() {
  const checks = [];
  return {
    checks,
    addCheck(name, passed, meta) {
      checks.push({ name, passed, ...(meta || {}) });
    },
  };
}

function makeFakePage(overrides = {}) {
  const listeners = new Map();
  let routeHandler = null;
  const gotoOpts = [];
  const page = {
    on(ev, fn) { listeners.set(ev, [...(listeners.get(ev) || []), fn]); },
    removeListener(ev, fn) { listeners.set(ev, (listeners.get(ev) || []).filter((h) => h !== fn)); },
    emit(ev, payload) { for (const fn of listeners.get(ev) || []) fn(payload); },
    route: async (_pattern, handler) => { routeHandler = handler; },
    goto: async (url, opts) => {
      gotoOpts.push({ url, opts });
      return overrides.goto ? overrides.goto(page, url, opts) : { status: () => 200, headers: () => ({}) };
    },
    title: overrides.title || (async () => 'Clean App'),
    waitForTimeout: overrides.waitForTimeout || (async () => {}),
    $$eval: overrides.$$eval || (async () => []),
    evaluate: overrides.evaluate || (async () => ({
      colors: { 'rgb(0, 0, 0)': 1 },
      fontSizes: { '16px': 1 },
      fontFamilies: { Inter: 1 },
      radii: { '4px': 1 },
      spacingValues: { '8px': 1 },
    })),
    screenshot: overrides.screenshot || (async () => Buffer.from('png')),
  };
  return { page, getRouteHandler: () => routeHandler, gotoOpts };
}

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
      const ceBrowser = { newContext: async () => ({ newPage: async () => ce.page, close: async () => {} }) };
      await new ConsoleErrorsModule()._crawl(ceBrowser, 'http://127.0.0.1:4123/', { maxPages: 1, waitMs: 0, stubThirdParty });
      assert.equal(ce.gotoOpts[0].opts.waitUntil, 'domcontentloaded');
      assert.equal(typeof ce.getRouteHandler() === 'function', stubThirdParty);
      if (stubThirdParty) {
        assert.deepEqual(await probeStubHandler(ce.getRouteHandler(), 'https://www.google-analytics.com/analytics.js'), { type: 'fulfill', status: 200 });
        assert.deepEqual(await probeStubHandler(ce.getRouteHandler(), 'http://127.0.0.1:4123/app.js'), { type: 'fallback' });
      }

      const cb = makeFakePage();
      const cbPw = { chromium: { launch: async () => ({ version: () => '120.0', newContext: async () => ({ newPage: async () => cb.page, close: async () => {} }), close: async () => {} }) } };
      await new CrossBrowserModule()._captureEngine(cbPw, 'chromium', 'http://127.0.0.1:4123/', { stubThirdParty }, false);
      assert.equal(cb.gotoOpts[0].opts.waitUntil, 'domcontentloaded');
      assert.equal(typeof cb.getRouteHandler() === 'function', stubThirdParty);

      const ds = makeFakePage();
      const dsBrowser = { newContext: async () => ({ newPage: async () => ds.page, close: async () => {} }) };
      await new DesignSystemComplianceModule()._crawl(dsBrowser, 'http://127.0.0.1:4123/', { maxPages: 1, stubThirdParty });
      assert.equal(ds.gotoOpts[0].opts.waitUntil, 'domcontentloaded');
      assert.equal(typeof ds.getRouteHandler() === 'function', stubThirdParty);
    }
  });

  it('console-errors rolls back transient attempt-1 errors on retry while keeping real attempt-2 errors', async () => {
    const runRetry = async (emitOnAttempt2) => {
      let attempts = 0;
      const { page } = makeFakePage({
        goto: async (p) => {
          attempts += 1;
          if (attempts === 1) {
            p.emit('console', { type: () => 'error', text: () => 'transient attempt-1 console noise' });
            p.emit('pageerror', new Error('transient attempt-1 pageerror'));
            p.emit('console', { type: () => 'error', text: () => 'googletagmanager.com/gtag/js blocked' });
            throw new Error('page.goto: net::ERR_CONNECTION_RESET');
          }
          if (emitOnAttempt2) {
            p.emit('console', { type: () => 'error', text: () => 'real attempt-2 failure' });
          }
          return { status: () => 200, headers: () => ({}) };
        },
      });
      const browser = { newContext: async () => ({ newPage: async () => page, close: async () => {} }) };
      const stats = await new ConsoleErrorsModule()._crawl(browser, 'http://127.0.0.1:4123/', {
        maxPages: 1, waitMs: 0, retries: 2, backoffMs: 1,
      });
      return { attempts, stats };
    };

    const clean = await runRetry(false);
    assert.equal(clean.attempts, 2);
    assert.equal(clean.stats.pagesVisited, 1);
    assert.equal(clean.stats.findings.size, 0);
    assert.equal(clean.stats.noisySuppressed, 0);

    const real = await runRetry(true);
    assert.equal(real.attempts, 2);
    assert.equal(real.stats.pagesVisited, 1);
    assert.equal(real.stats.findings.size, 1);
    const texts = Array.from(real.stats.findings.values()).map((f) => f.text);
    assert.deepEqual(texts, ['real attempt-2 failure']);
  });

  it('cross-browser rolls back transient attempt-1 errors on retry and recovers cleanly', async () => {
    let attempts = 0;
    const { page } = makeFakePage({
      goto: async (p) => {
        attempts += 1;
        if (attempts === 1) {
          p.emit('console', { type: () => 'error', text: () => 'transient reset error' });
          throw new Error('page.goto: net::ERR_CONNECTION_RESET');
        }
        return { status: () => 200, headers: () => ({}) };
      },
    });
    const pw = { chromium: { launch: async () => ({ version: () => '120.0', newContext: async () => ({ newPage: async () => page, close: async () => {} }), close: async () => {} }) } };
    const res = await new CrossBrowserModule()._captureEngine(pw, 'chromium', 'http://127.0.0.1:4123/', { retries: 2, backoffMs: 1 }, false);
    assert.equal(attempts, 2);
    assert.equal(res.navigationFailure, null);
    assert.equal(res.status, 200);
    assert.deepEqual(res.consoleErrors, []);
    assert.deepEqual(res.pageErrors, []);
  });
});

describe('GT-S.0 final3 positive controls — bounded withPageTimeout & bot-challenge honesty', () => {
  it('design-system-compliance bounds stalled page.evaluate and emits honest NOT CHECKED (never fake PASSED)', async () => {
    const neverResolve = () => new Promise(() => {});
    const mod = new DesignSystemComplianceModule();

    await assert.rejects(
      () => mod._collectStyles({ evaluate: neverResolve }, 100, 40),
      (err) => err && err.code === 'PAGE_CALL_TIMEOUT',
    );

    let contextClosed = false;
    const { page } = makeFakePage({ evaluate: neverResolve });
    const browser = {
      newContext: async () => ({ newPage: async () => page, close: async () => { contextClosed = true; } }),
    };
    const startedAt = Date.now();
    const stats = await mod._crawl(browser, 'http://127.0.0.1:4123/', { maxPages: 1, timeout: 60 });
    assert.ok(Date.now() - startedAt < 2000, 'stalled evaluate must not hang');
    assert.equal(contextClosed, true);
    assert.equal(stats.pagesVisited, 0);
    assert.match(stats.start?.error || '', /timed out/i);

    const rec = makeRecorder();
    mod._report(rec, stats, 'http://127.0.0.1:4123/', {});
    assert.equal(rec.checks.length, 1);
    assert.equal(rec.checks[0].passed, false);
    assert.equal(rec.checks[0].notChecked, true);
  });

  it('cross-browser bounds stalled page.screenshot and page.title via withPageTimeout and closes context/browser', async () => {
    const neverResolve = () => new Promise(() => {});
    let contextClosed = false;
    let browserClosed = false;
    const { page } = makeFakePage({ title: neverResolve, screenshot: neverResolve });
    const pw = {
      chromium: {
        launch: async () => ({
          version: () => '120.0',
          newContext: async () => ({ newPage: async () => page, close: async () => { contextClosed = true; } }),
          close: async () => { browserClosed = true; },
        }),
      },
    };
    const startedAt = Date.now();
    const res = await new CrossBrowserModule()._captureEngine(pw, 'chromium', 'http://127.0.0.1:4123/', { timeout: 60 }, false);
    assert.ok(Date.now() - startedAt < 2000, 'stalled page calls must be bounded');
    assert.equal(res.screenshotTimedOut, true);
    assert.equal(res.screenshotBuffer, null);
    assert.equal(contextClosed, true);
    assert.equal(browserClosed, true);
  });

  it('cross-browser emits honest NOT CHECKED on HTTP 429 / bot-challenge or reference navigation timeout', async () => {
    const mod = new CrossBrowserModule();
    const { page } = makeFakePage({
      goto: async () => ({ status: () => 403, headers: () => ({ 'cf-mitigated': 'challenge' }) }),
      title: async () => 'Just a moment...',
    });
    const pw = { chromium: { launch: async () => ({ version: () => '120.0', newContext: async () => ({ newPage: async () => page, close: async () => {} }), close: async () => {} }) } };
    const ch = await mod._captureEngine(pw, 'chromium', 'http://127.0.0.1:4123/', { timeout: 500 }, false);
    assert.match(ch.refused || '', /bot challenge/i);

    const recBlocked = makeRecorder();
    mod._report(recBlocked, {
      chromium: ch,
      firefox: { launched: false, skipReason: 'no binary' },
      webkit: { launched: false, skipReason: 'no binary' },
    }, 'http://127.0.0.1:4123/', {});
    const ncBlocked = recBlocked.checks.find((c) => c.name === 'crossBrowser:not-checked');
    assert.ok(ncBlocked && ncBlocked.passed === false && ncBlocked.notChecked === true);
    assert.equal(recBlocked.checks.some((c) => c.name === 'cross-browser:summary'), false);

    const recTimeout = makeRecorder();
    mod._report(recTimeout, {
      chromium: { launched: true, version: '120.0', navigationFailure: 'Timeout exceeded', status: null, refused: null, pageErrors: [], consoleErrors: [], screenshotBuffer: null },
      firefox: { launched: false, skipReason: 'no binary' },
      webkit: { launched: false, skipReason: 'no binary' },
    }, 'http://127.0.0.1:4123/', {});
    const ncTimeout = recTimeout.checks.find((c) => c.name === 'crossBrowser:not-checked');
    assert.ok(ncTimeout && ncTimeout.passed === false && ncTimeout.notChecked === true);
  });
});

describe('GT-S.0 final3 negative controls — clean pages, error-path cleanup, missing Playwright', () => {
  it('clean pages produce 0 false findings and close context/browser even when newPage throws', async () => {
    const ceClosed = { ok: false };
    const { page: cePage } = makeFakePage();
    const ceStats = await new ConsoleErrorsModule()._crawl(
      { newContext: async () => ({ newPage: async () => cePage, close: async () => { ceClosed.ok = true; } }) },
      'http://127.0.0.1:4123/',
      { maxPages: 1, waitMs: 0 },
    );
    assert.equal(ceClosed.ok, true);
    const ceRec = makeRecorder();
    new ConsoleErrorsModule()._report(ceRec, ceStats, 'http://127.0.0.1:4123/');
    assert.equal(ceRec.checks.filter((c) => !c.passed).length, 0);

    const dsClosed = { ok: false };
    const { page: dsPage } = makeFakePage();
    const dsStats = await new DesignSystemComplianceModule()._crawl(
      { newContext: async () => ({ newPage: async () => dsPage, close: async () => { dsClosed.ok = true; } }) },
      'http://127.0.0.1:4123/',
      { maxPages: 1 },
    );
    assert.equal(dsClosed.ok, true);
    const dsRec = makeRecorder();
    new DesignSystemComplianceModule()._report(dsRec, dsStats, 'http://127.0.0.1:4123/', {});
    assert.equal(dsRec.checks.filter((c) => !c.passed).length, 0);

    let errCtxClosed = false;
    let errBrowserClosed = false;
    const errPw = {
      chromium: {
        launch: async () => ({
          version: () => '120.0',
          newContext: async () => ({
            newPage: async () => { throw new Error('boom during newPage'); },
            close: async () => { errCtxClosed = true; },
          }),
          close: async () => { errBrowserClosed = true; },
        }),
      },
    };
    await assert.rejects(() => new CrossBrowserModule()._captureEngine(errPw, 'chromium', 'http://127.0.0.1:4123/', {}, false), /boom during newPage/);
    assert.equal(errCtxClosed, true);
    assert.equal(errBrowserClosed, true);
  });

  it('missing Playwright emits honest NOT CHECKED (passed: false, notChecked: true) in all 3 modules', async () => {
    const originalResolve = Module._resolveFilename;
    Module._resolveFilename = function (request, parent, ...rest) {
      if (request === 'playwright') {
        const err = new Error(`Cannot find module '${request}'`);
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      }
      return originalResolve.call(this, request, parent, ...rest);
    };
    try {
      const config = { getModuleConfig: () => ({ url: 'https://example.com' }), get: () => undefined };
      for (const Mod of [ConsoleErrorsModule, CrossBrowserModule, DesignSystemComplianceModule]) {
        const rec = makeRecorder();
        await new Mod().run(rec, config);
        assert.equal(rec.checks.length, 1);
        assert.equal(rec.checks[0].passed, false);
        assert.equal(rec.checks[0].notChecked, true);
      }
    } finally {
      Module._resolveFilename = originalResolve;
    }
  });
});

describe('GT-S.0 final3 static contract — zero raw page.goto and <= 500 lines', () => {
  for (const rel of [
    'src/modules/console-errors.js',
    'src/modules/cross-browser.js',
    'src/modules/design-system-compliance.js',
  ]) {
    it(`${rel} wires playwright-stability, has zero raw page.goto(, and stays <= 500 lines`, () => {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const lineCount = src.split('\n').length;
      assert.match(src, /require\(['"]\.\.\/core\/playwright-stability['"]\)/);
      assert.match(src, /\bstableGoto\(/);
      assert.match(src, /\binstallThirdPartyStubs\(/);
      assert.match(src, /\bwithPageTimeout\(/);
      assert.doesNotMatch(src, /\bpage\.goto\(/);
      assert.ok(lineCount <= 500, `${rel} has ${lineCount} lines (must be <= 500)`);
    });
  }
});
