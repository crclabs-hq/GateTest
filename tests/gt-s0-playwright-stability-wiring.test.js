'use strict';

/**
 * GT-S.0 control-pair tests: src/core/playwright-stability.js wired into
 * chaos.js, runtime-errors.js, and live-crawler-browser-engine.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ChaosModule = require('../src/modules/chaos');
const RuntimeErrorsModule = require('../src/modules/runtime-errors');
const { crawlWithBrowser } = require('../src/modules/live-crawler-browser-engine');
const { installThirdPartyStubs, isThirdPartyUrl } = require('../src/core/playwright-stability');

const ROOT = path.resolve(__dirname, '..');

function makeRuntimeBrowser(gotoImpl) {
  const listeners = new Map();
  let routeHandler = null;
  const page = {
    on(ev, fn) { listeners.set(ev, [...(listeners.get(ev) || []), fn]); },
    emit(ev, payload) { for (const fn of listeners.get(ev) || []) fn(payload); },
    route: async (_p, h) => { routeHandler = h; },
    goto: (url, opts) => gotoImpl(page, url, opts),
    url: () => 'http://127.0.0.1:4123/',
    title: async () => 'App Home',
    evaluate: async () => null,
    waitForTimeout: async () => {},
  };
  return {
    browser: { newContext: async () => ({ newPage: async () => page, close: async () => {} }) },
    getRouteHandler: () => routeHandler,
  };
}

function makeCrawlerPlaywright(gotoImpl) {
  let routeInstalled = false;
  const page = {
    on() {},
    route: async () => { routeInstalled = true; },
    goto: gotoImpl,
    url: () => 'http://127.0.0.1:4123/',
    content: async () => `<html><head><title>OK</title></head><body>${'visible text '.repeat(10)}</body></html>`,
    title: async () => 'OK',
    evaluate: async (fn, arg) => {
      if (typeof arg === 'string') return [];
      const src = String(fn);
      if (src.includes('innerText')) return 'visible text '.repeat(10);
      return src.includes('canonical') ? null : [];
    },
  };
  const context = { newPage: async () => page, route: async () => {}, addCookies: async () => {} };
  return {
    playwright: { chromium: { launch: async () => ({ newContext: async () => context, close: async () => {} }) } },
    wasRouteInstalled: () => routeInstalled,
  };
}

const makeCrawlerCtx = (extra = {}) => ({
  baseUrl: 'http://127.0.0.1:4123/', maxPages: 3, timeout: 2000, pageTimeout: 500,
  gotoBackoffMs: 1, checkExternal: false, visited: new Set(), pages: [], errors: [],
  brokenLinks: [], brokenImages: [], queue: ['http://127.0.0.1:4123/'], redirects: [],
  timedOutPages: [], rateLimited: [], guard: null, auth: undefined, ...extra,
});

describe('GT-S.0 positive control — transient ERR_CONNECTION_RESET recovers on retry', () => {
  it('runtime-errors retries once, clears stale attempt-1 failure noise, and succeeds', async () => {
    let attempts = 0;
    const { browser, getRouteHandler } = makeRuntimeBrowser(async (page) => {
      if (++attempts === 1) {
        page.emit('requestfailed', {
          url: () => 'http://127.0.0.1:4123/', method: () => 'GET',
          failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' }), resourceType: () => 'document',
        });
        throw new Error('page.goto: net::ERR_CONNECTION_RESET');
      }
      return { status: () => 200, headers: () => ({}) };
    });
    const captured = await new RuntimeErrorsModule()._captureRuntime(browser, 'http://127.0.0.1:4123/', {
      timeoutMs: 5000, backoffMs: 1, retries: 3, memoryCheckMs: 0,
    });
    assert.equal(attempts, 2);
    assert.equal(typeof getRouteHandler(), 'function');
    assert.equal(captured.navigationFailure, null);
    assert.equal(captured.status, 200);
    assert.equal(captured.requestFailures.length, 0);
  });

  it('live-crawler-browser-engine retries transient reset and records page cleanly', async () => {
    let attempts = 0;
    const { playwright, wasRouteInstalled } = makeCrawlerPlaywright(async () => {
      if (++attempts === 1) throw new Error('page.goto: net::ERR_CONNECTION_RESET');
      return { status: () => 200, request: () => ({ timing: () => ({ responseStart: 5 }) }), headers: () => ({}) };
    });
    const ctx = makeCrawlerCtx();
    await crawlWithBrowser(playwright, ctx);
    assert.equal(attempts, 2);
    assert.equal(wasRouteInstalled(), true);
    assert.equal(ctx.pages.length, 1);
    assert.equal(ctx.pages[0].status, 200);
    assert.equal(ctx.errors.length, 0);
  });

  it('chaos _preflight recovers from transient reset on baseline load', async () => {
    let attempts = 0;
    const page = {
      route: async () => {},
      goto: async () => {
        if (++attempts === 1) throw new Error('page.goto: net::ERR_CONNECTION_RESET');
        return { status: () => 200, headers: () => ({}) };
      },
      title: async () => 'Healthy App',
    };
    const browser = { newContext: async () => ({ newPage: async () => page, close: async () => {} }) };
    assert.equal(await new ChaosModule()._preflight(browser, 'http://127.0.0.1:4123/'), null);
    assert.equal(attempts, 2);
  });
});

describe('GT-S.0 negative control — permanent failures fail closed & HTTP 500 is never masked', () => {
  it('permanent ERR_NAME_NOT_RESOLVED fails closed on attempt 1 with zero retries', async () => {
    let attempts = 0;
    const { browser } = makeRuntimeBrowser(async () => {
      attempts += 1;
      throw new Error('page.goto: net::ERR_NAME_NOT_RESOLVED');
    });
    const mod = new RuntimeErrorsModule();
    const captured = await mod._captureRuntime(browser, 'https://nonexistent.invalid/', {
      timeoutMs: 5000, backoffMs: 1, retries: 3, memoryCheckMs: 0,
    });
    assert.equal(attempts, 1, 'permanent DNS failure must not waste retries');
    assert.match(captured.navigationFailure, /ERR_NAME_NOT_RESOLVED/);
    const checks = [];
    mod._reportCaptured({ addCheck: (name, passed, meta) => checks.push({ name, passed, meta }) }, captured, 'https://nonexistent.invalid/');
    assert.equal(checks.find((c) => c.name === 'runtime-errors:navigation')?.passed, false);
  });

  it('3 consecutive transient failures exhaust retries and fail closed', async () => {
    let attempts = 0;
    const { browser } = makeRuntimeBrowser(async () => {
      attempts += 1;
      throw new Error('page.goto: net::ERR_CONNECTION_RESET');
    });
    const captured = await new RuntimeErrorsModule()._captureRuntime(browser, 'http://127.0.0.1:4123/', {
      timeoutMs: 5000, backoffMs: 1, retries: 3, memoryCheckMs: 0,
    });
    assert.equal(attempts, 3);
    assert.match(captured.navigationFailure, /all 3 attempts failed/);
  });

  it('HTTP 500 is returned on attempt 1 without retry or masking across callers', async () => {
    let rtAttempts = 0;
    const { browser } = makeRuntimeBrowser(async () => { rtAttempts += 1; return { status: () => 500, headers: () => ({}) }; });
    const rt = new RuntimeErrorsModule();
    const captured = await rt._captureRuntime(browser, 'http://127.0.0.1:4123/', { timeoutMs: 5000, backoffMs: 1, retries: 3, memoryCheckMs: 0 });
    assert.equal(rtAttempts, 1);
    assert.equal(captured.status, 500);
    const rtChecks = [];
    rt._reportCaptured({ addCheck: (name, passed, meta) => rtChecks.push({ name, passed, meta }) }, captured, 'http://127.0.0.1:4123/');
    assert.equal(rtChecks.find((c) => c.name === 'runtime-errors:initial-status')?.passed, false);

    let crawlAttempts = 0;
    const { playwright } = makeCrawlerPlaywright(async () => {
      crawlAttempts += 1;
      return { status: () => 500, request: () => ({ timing: () => ({ responseStart: 4 }) }), headers: () => ({}) };
    });
    const ctx = makeCrawlerCtx();
    await crawlWithBrowser(playwright, ctx);
    assert.equal(crawlAttempts, 1);
    assert.ok(ctx.errors.some((e) => e.type === 'http-error' && e.status === 500));

    let chaosAttempts = 0;
    const chaosPage = {
      route: async () => {},
      context: () => ({ newCDPSession: async () => ({ send: async () => {} }) }),
      goto: async () => { chaosAttempts += 1; return { status: () => 500 }; },
      evaluate: async () => 120,
    };
    const chaosBrowser = { newContext: async () => ({ newPage: async () => chaosPage, close: async () => {} }) };
    const chaosChecks = [];
    await new ChaosModule()._testSlowNetwork(chaosBrowser, 'http://127.0.0.1:4123/', {
      addCheck: (name, passed, meta) => chaosChecks.push({ name, passed, meta }),
    });
    assert.equal(chaosAttempts, 1);
    assert.equal(chaosChecks.find((c) => c.name === 'chaos:slow-network')?.passed, false);
  });

  it('crawlWithBrowser preserves TimeoutError classification within pageTimeout budget', async () => {
    let attempts = 0;
    const { playwright } = makeCrawlerPlaywright(async () => {
      attempts += 1;
      await new Promise((r) => setTimeout(r, 60));
      const err = new Error('Navigation timed out');
      err.name = 'TimeoutError';
      throw err;
    });
    const ctx = makeCrawlerCtx({ pageTimeout: 50, gotoRetries: 3, gotoBackoffMs: 10 });
    await crawlWithBrowser(playwright, ctx);
    assert.equal(attempts, 1, 'stalled timeout must not blow pageTimeout budget');
    assert.equal(ctx.timedOutPages.length, 1);
  });
});

describe('GT-S.0 same-origin / localhost control — third-party stubs never block target app', () => {
  it('stubs trackers with 204 and passes localhost/target URLs via route.fallback()', async () => {
    let handler;
    const counters = await installThirdPartyStubs({ route: async (_p, h) => { handler = h; } });
    const actions = [];
    const dispatch = async (url) => {
      const route = {
        request: () => ({ url: () => url }),
        fulfill: async (resp) => actions.push({ url, action: 'fulfill', status: resp.status }),
        fallback: async () => actions.push({ url, action: 'fallback' }),
        continue: async () => actions.push({ url, action: 'continue' }),
      };
      await handler(route, route.request());
    };
    await dispatch('https://www.google-analytics.com/collect');
    await dispatch('https://static.hotjar.com/c/hotjar-123.js');
    await dispatch('http://127.0.0.1:3000/');
    await dispatch('http://127.0.0.1:3000/?ref=google-analytics.com');
    await dispatch('https://target.example.com/api/data');
    assert.equal(counters.stubbed, 2);
    assert.deepEqual(actions, [
      { url: 'https://www.google-analytics.com/collect', action: 'fulfill', status: 204 },
      { url: 'https://static.hotjar.com/c/hotjar-123.js', action: 'fulfill', status: 204 },
      { url: 'http://127.0.0.1:3000/', action: 'fallback' },
      { url: 'http://127.0.0.1:3000/?ref=google-analytics.com', action: 'fallback' },
      { url: 'https://target.example.com/api/data', action: 'fallback' },
    ]);
    assert.equal(isThirdPartyUrl('http://localhost:3000/docs/sentry.io'), false);
  });
});

describe('GT-S.0 Doctrine 4 source ratchet — all three modules import playwright-stability', () => {
  for (const rel of ['src/modules/chaos.js', 'src/modules/runtime-errors.js', 'src/modules/live-crawler-browser-engine.js']) {
    it(`${rel} imports ../core/playwright-stability and has zero bare page.goto calls`, () => {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\.\/core\/playwright-stability['"]\)/);
      assert.doesNotMatch(src, /\bpage\.goto\(/);
    });
  }
});
