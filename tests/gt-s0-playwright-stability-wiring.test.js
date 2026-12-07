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

function makeCrawlerPlaywright(gotoImpl, { brokenImgs = [] } = {}) {
  const listeners = new Map();
  let routeHandler = null;
  const page = {
    on(ev, fn) { listeners.set(ev, [...(listeners.get(ev) || []), fn]); },
    emit(ev, payload) { for (const fn of listeners.get(ev) || []) fn(payload); },
    route: async (_p, h) => { routeHandler = h; },
    goto: (url, opts) => gotoImpl(page, url, opts),
    url: () => 'http://127.0.0.1:4123/',
    content: async () => `<html><head><title>OK</title></head><body>${'visible text '.repeat(10)}</body></html>`,
    title: async () => 'OK',
    evaluate: async (fn, arg) => {
      if (typeof arg === 'string') return [];
      const src = String(fn);
      if (src.includes('innerText')) return 'visible text '.repeat(10);
      if (src.includes('naturalWidth')) return brokenImgs;
      return src.includes('canonical') ? null : [];
    },
  };
  const context = { newPage: async () => page, route: async () => {}, addCookies: async () => {} };
  return {
    playwright: { chromium: { launch: async () => ({ newContext: async () => context, close: async () => {} }) } },
    wasRouteInstalled: () => typeof routeHandler === 'function',
    getRouteHandler: () => routeHandler,
  };
}

const makeCrawlerCtx = (extra = {}) => ({
  baseUrl: 'http://127.0.0.1:4123/', maxPages: 3, timeout: 2000, pageTimeout: 500,
  gotoBackoffMs: 1, checkExternal: false, visited: new Set(), pages: [], errors: [],
  brokenLinks: [], brokenImages: [], queue: ['http://127.0.0.1:4123/'], redirects: [],
  timedOutPages: [], rateLimited: [], guard: null, auth: undefined, ...extra,
});
const okCrawlResp = (status = 200) => ({ status: () => status, request: () => ({ timing: () => ({ responseStart: 5 }) }), headers: () => ({}) });

async function runStubs(opts, reqs) {
  let handler;
  const counters = await installThirdPartyStubs({ route: async (_p, h) => { handler = h; } }, opts);
  const actions = [];
  for (const r of reqs) {
    const req = { url: () => r.url, ...(r.type ? { resourceType: () => r.type } : {}), ...(r.nav ? { isNavigationRequest: () => true } : {}), ...(r.subframe ? { frame: () => ({ parentFrame: () => ({}) }) } : {}) };
    await handler({
      request: () => req,
      fulfill: async (resp) => actions.push({ url: r.url, action: 'fulfill', status: resp.status, resp }),
      fallback: async () => actions.push({ url: r.url, action: 'fallback' }),
      continue: async () => actions.push({ url: r.url, action: 'continue' }),
    }, req);
  }
  return { counters, actions };
}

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
      return okCrawlResp(200);
    });
    const ctx = makeCrawlerCtx();
    await crawlWithBrowser(playwright, ctx);
    assert.equal(attempts, 2);
    assert.equal(wasRouteInstalled(), true);
    assert.equal(ctx.pages.length, 1);
    assert.equal(ctx.pages[0].status, 200);
    assert.equal(ctx.errors.length, 0);
  });

  it('live-crawler-browser-engine rolls back transient attempt-1 console error on retry, keeps real attempt-2 error', async () => {
    const runRetry = async (emitOnAttempt2) => {
      let attempt = 0;
      const { playwright } = makeCrawlerPlaywright(async (page) => {
        if (++attempt === 1) {
          page.emit('console', { type: () => 'error', text: () => 'transient attempt-1 noise' });
          throw new Error('page.goto: net::ERR_CONNECTION_RESET');
        }
        if (emitOnAttempt2) page.emit('console', { type: () => 'error', text: () => 'real attempt-2 failure' });
        return okCrawlResp(200);
      });
      const ctx = makeCrawlerCtx();
      await crawlWithBrowser(playwright, ctx);
      return ctx.errors.find((e) => e.type === 'console-errors') || null;
    };
    assert.equal(await runRetry(false), null);
    const ce = await runRetry(true);
    assert.ok(ce && ce.details.length === 1 && ce.details[0].text === 'real attempt-2 failure');
  });

  it('chaos _preflight recovers from transient reset & retry clears stale chaos arrays', async () => {
    const runChaos = async (method, pattern, staleUrl, liveUrl) => {
      let attempt = 0;
      const routes = new Map();
      const page = {
        route: async (p, h) => { routes.set(p, h); },
        goto: async () => {
          if (pattern) routes.get(pattern)({ request: () => ({ url: () => (attempt === 0 ? staleUrl : liveUrl) }), abort: () => {}, continue: () => {} });
          if (++attempt === 1) throw new Error('page.goto: net::ERR_CONNECTION_RESET');
          return { status: () => 200, headers: () => ({}) };
        },
        title: async () => 'Healthy App', waitForTimeout: async () => {}, evaluate: async () => true,
      };
      const checks = [];
      const browser = { newContext: async () => ({ newPage: async () => page, close: async () => {} }) };
      const ret = await new ChaosModule()[method](browser, 'http://127.0.0.1:4123/', { addCheck: (name, passed, meta) => checks.push({ name, passed, meta }) });
      return { attempt, ret, check: checks[0] };
    };
    const pre = await runChaos('_preflight');
    assert.equal(pre.ret, null);
    assert.equal(pre.attempt, 2);
    const origRandom = Math.random;
    Math.random = () => 0.9;
    try {
      const api = await runChaos('_testApiFailures', '**/api/**', 'http://127.0.0.1:4123/api/stale', 'http://127.0.0.1:4123/api/live');
      assert.equal(api.attempt, 2);
      assert.deepEqual(api.check.meta.details, ['http://127.0.0.1:4123/api/live']);
    } finally { Math.random = origRandom; }
    const css = await runChaos('_testMissingResources', '**/*.css', 'http://127.0.0.1:4123/stale.css', 'http://127.0.0.1:4123/live.css');
    assert.equal(css.attempt, 2);
    assert.match(css.check.meta.message, /\(1 stylesheets blocked\)/);
  });
});

describe('GT-S.0 negative control — permanent failures fail closed & HTTP 500 is never masked', () => {
  it('permanent ERR_NAME_NOT_RESOLVED fails closed on attempt 1 with zero retries', async () => {
    let attempts = 0;
    const { browser } = makeRuntimeBrowser(async () => { attempts += 1; throw new Error('page.goto: net::ERR_NAME_NOT_RESOLVED'); });
    const mod = new RuntimeErrorsModule();
    const captured = await mod._captureRuntime(browser, 'https://nonexistent.invalid/', { timeoutMs: 5000, backoffMs: 1, retries: 3, memoryCheckMs: 0 });
    assert.equal(attempts, 1, 'permanent DNS failure must not waste retries');
    assert.match(captured.navigationFailure, /ERR_NAME_NOT_RESOLVED/);
    const checks = [];
    mod._reportCaptured({ addCheck: (name, passed, meta) => checks.push({ name, passed, meta }) }, captured, 'https://nonexistent.invalid/');
    assert.equal(checks.find((c) => c.name === 'runtime-errors:navigation')?.passed, false);
  });

  it('3 consecutive transient failures exhaust retries and fail closed', async () => {
    let attempts = 0;
    const { browser } = makeRuntimeBrowser(async () => { attempts += 1; throw new Error('page.goto: net::ERR_CONNECTION_RESET'); });
    const captured = await new RuntimeErrorsModule()._captureRuntime(browser, 'http://127.0.0.1:4123/', { timeoutMs: 5000, backoffMs: 1, retries: 3, memoryCheckMs: 0 });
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
    const { playwright } = makeCrawlerPlaywright(async () => { crawlAttempts += 1; return okCrawlResp(500); });
    const ctx = makeCrawlerCtx();
    await crawlWithBrowser(playwright, ctx);
    assert.equal(crawlAttempts, 1);
    assert.ok(ctx.errors.some((e) => e.type === 'http-error' && e.status === 500));

    let chaosAttempts = 0;
    const chaosPage = { route: async () => {}, context: () => ({ newCDPSession: async () => ({ send: async () => {} }) }), goto: async () => { chaosAttempts += 1; return { status: () => 500 }; }, evaluate: async () => 120 };
    const chaosBrowser = { newContext: async () => ({ newPage: async () => chaosPage, close: async () => {} }) };
    const chaosChecks = [];
    await new ChaosModule()._testSlowNetwork(chaosBrowser, 'http://127.0.0.1:4123/', { addCheck: (name, passed, meta) => chaosChecks.push({ name, passed, meta }) });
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
    const { counters, actions } = await runStubs(undefined, [
      { url: 'https://www.google-analytics.com/collect' },
      { url: 'https://static.hotjar.com/c/hotjar-123.js' },
      { url: 'http://127.0.0.1:3000/' },
      { url: 'http://127.0.0.1:3000/?ref=google-analytics.com' },
      { url: 'https://target.example.com/api/data' },
    ]);
    assert.equal(counters.stubbed, 2);
    assert.deepEqual(actions.map(({ url, action, status }) => (status ? { url, action, status } : { url, action })), [
      { url: 'https://www.google-analytics.com/collect', action: 'fulfill', status: 204 },
      { url: 'https://static.hotjar.com/c/hotjar-123.js', action: 'fulfill', status: 204 },
      { url: 'http://127.0.0.1:3000/', action: 'fallback' },
      { url: 'http://127.0.0.1:3000/?ref=google-analytics.com', action: 'fallback' },
      { url: 'https://target.example.com/api/data', action: 'fallback' },
    ]);
    assert.equal(isThirdPartyUrl('http://localhost:3000/docs/sentry.io'), false);
  });

  it('fulfills tracker <img> pixels with 1x1 GIF while real broken same-origin <img> still reports', async () => {
    const { actions } = await runStubs({ targetUrl: 'http://127.0.0.1:4123/' }, [
      { url: 'https://www.google-analytics.com/collect?v=1', type: 'image' },
      { url: 'http://127.0.0.1:4123/missing.png', type: 'image' },
    ]);
    const gif = actions[0].resp;
    assert.equal(gif?.status, 200);
    assert.equal(gif?.contentType, 'image/gif');
    assert.ok(Buffer.isBuffer(gif?.body) && gif.body.length === 43 && gif.body.subarray(0, 6).toString('ascii') === 'GIF89a' && gif.body.readUInt16LE(6) === 1);
    assert.equal(actions[1].action, 'fallback');

    const ctxPixel = makeCrawlerCtx();
    await crawlWithBrowser(makeCrawlerPlaywright(async () => okCrawlResp(), { brokenImgs: [] }).playwright, ctxPixel);
    assert.equal(ctxPixel.brokenImages.length, 0);
    const ctxBroken = makeCrawlerCtx();
    await crawlWithBrowser(makeCrawlerPlaywright(async () => okCrawlResp(), { brokenImgs: ['http://127.0.0.1:4123/missing.png'] }).playwright, ctxBroken);
    assert.deepEqual(ctxBroken.brokenImages.map((b) => b.image), ['http://127.0.0.1:4123/missing.png']);
  });

  it('never stubs main-frame navigation or first-party assets when target is in THIRD_PARTY_HOSTS', async () => {
    const { counters, actions } = await runStubs({ targetUrl: 'https://sentry.io/' }, [
      { url: 'https://sentry.io/', type: 'document', nav: true },
      { url: 'https://sentry.io/app.js', type: 'script' },
      { url: 'https://cdn.sentry.io/app.js', type: 'script' },
      { url: 'https://www.google-analytics.com/analytics.js', type: 'script' },
      { url: 'https://www.googletagmanager.com/ns.html?id=GTM-1', type: 'document', subframe: true },
      { url: 'https://static.hotjar.com/theme.css', type: 'stylesheet' },
      { url: 'https://api.segment.io/v1/t', type: 'fetch' },
      { url: 'https://api.mixpanel.com/track', type: 'xhr' },
      { url: 'https://www.google-analytics.com/collect', type: 'other' },
    ]);
    assert.equal(counters.stubbed, 6);
    assert.deepEqual(actions.map(({ action, resp }) => (resp ? { action, status: resp.status, ct: resp.contentType || resp.headers?.['content-type'], body: resp.body } : { action })), [
      { action: 'fallback' },
      { action: 'fallback' },
      { action: 'fallback' },
      { action: 'fulfill', status: 200, ct: 'application/javascript', body: '' },
      { action: 'fulfill', status: 200, ct: 'text/html', body: '' },
      { action: 'fulfill', status: 200, ct: 'text/css', body: '' },
      { action: 'fulfill', status: 200, ct: 'application/json', body: '{}' },
      { action: 'fulfill', status: 200, ct: 'application/json', body: '{}' },
      { action: 'fulfill', status: 204, ct: 'text/plain', body: '' },
    ]);
    assert.equal(isThirdPartyUrl('https://cdn.sentry.io/app.js', { targetUrl: 'https://www.sentry.io/' }), false);
    const navNoTarget = await runStubs(undefined, [{ url: 'https://sentry.io/', type: 'document', nav: true }]);
    assert.equal(navNoTarget.actions[0].action, 'fallback');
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
