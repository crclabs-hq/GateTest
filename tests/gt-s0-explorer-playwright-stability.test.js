'use strict';

/**
 * GT-S.0 control-pair tests: src/core/playwright-stability.js wired into
 * src/modules/explorer.js (installThirdPartyStubs, stableGoto, withPageTimeout).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ExplorerModule = require('../src/modules/explorer');

const ROOT = path.resolve(__dirname, '..');
const EXPLORER_PATH = path.join(ROOT, 'src', 'modules', 'explorer.js');
const BASE_URL = 'http://127.0.0.1:4123/';

function makeRecorder() {
  const checks = [];
  return {
    checks,
    addCheck(name, passed, meta) {
      checks.push({ name, passed, ...(meta || {}) });
    },
  };
}

function makeConfig(moduleOverrides = {}) {
  return {
    getModuleConfig: () => ({
      url: BASE_URL,
      maxPages: 2,
      timeout: 2000,
      backoffMs: 1,
      viewports: [{ width: 1280, height: 800, name: 'desktop' }],
      ...moduleOverrides,
    }),
    get: () => undefined,
  };
}

async function runWithFakePlaywright(fakePlaywright, fn) {
  const origLoad = Module._load;
  const origNoArtifacts = process.env.GATETEST_NO_ARTIFACTS;
  process.env.GATETEST_NO_ARTIFACTS = '1';
  Module._load = function patchedLoad(request, ...rest) {
    if (request === 'playwright') {
      if (fakePlaywright instanceof Error) throw fakePlaywright;
      return fakePlaywright;
    }
    return origLoad.call(this, request, ...rest);
  };
  try {
    return await fn();
  } finally {
    Module._load = origLoad;
    if (origNoArtifacts === undefined) {
      delete process.env.GATETEST_NO_ARTIFACTS;
    } else {
      process.env.GATETEST_NO_ARTIFACTS = origNoArtifacts;
    }
  }
}

function makeMockHarness(opts = {}) {
  const listeners = new Map();
  const gotoCalls = [];
  let routeHandler = null;
  let routePattern = null;
  let currentUrl = opts.initialUrl || BASE_URL;
  let contextClosed = 0;
  let browserClosed = 0;
  let htmlLen = 200;

  const page = {
    on(ev, fn) {
      listeners.set(ev, [...(listeners.get(ev) || []), fn]);
    },
    removeListener(ev, fn) {
      listeners.set(ev, (listeners.get(ev) || []).filter((f) => f !== fn));
    },
    emit(ev, payload) {
      for (const fn of listeners.get(ev) || []) fn(payload);
    },
    route: async (pattern, handler) => {
      routePattern = pattern;
      routeHandler = handler;
    },
    goto: async (url, gotoOpts) => {
      gotoCalls.push({ url, opts: gotoOpts });
      currentUrl = url;
      if (opts.gotoImpl) return opts.gotoImpl(page, url, gotoOpts, (next) => { currentUrl = next; });
      return { status: () => 200, headers: () => ({}) };
    },
    url: () => currentUrl,
    title: async () => (opts.titleImpl ? opts.titleImpl() : 'Healthy App'),
    waitForTimeout: async () => {},
    $: async (selector) => {
      if (opts.queryImpl) return opts.queryImpl(selector);
      if (selector === '#nav-btn') {
        return {
          click: async () => {
            htmlLen += 120;
            if (opts.buttonNavigatesTo) currentUrl = opts.buttonNavigatesTo;
          },
        };
      }
      if (selector === '#ok-link') {
        return {
          evaluate: async () => false,
        };
      }
      return null;
    },
    evaluate: async (fn, arg) => {
      if (opts.evaluateImpl) return opts.evaluateImpl(fn, arg);
      const src = String(fn);
      if (src.includes('getBoundingClientRect')) {
        return opts.elements || [
          { type: 'button', selector: '#nav-btn', description: 'Button: "Open"', visible: true },
          { type: 'link', selector: '#ok-link', href: '/about', description: 'Link: "About"', visible: true },
        ];
      }
      if (src.includes("querySelectorAll('a[href]')")) return opts.linksImpl ? opts.linksImpl() : [];
      if (src.includes('innerHTML.length')) return htmlLen;
      if (src.includes('querySelectorAll(sel)')) return 0;
      if (src.includes('suspicious-href')) return true;
      if (src.includes('scrollWidth')) return false;
      if (src.includes('getComputedStyle')) return [];
      if (src.includes('naturalWidth')) return [];
      return false;
    },
    screenshot: async () => {},
  };

  const context = {
    newPage: async () => {
      if (opts.newPageError) throw opts.newPageError;
      return page;
    },
    close: async () => { contextClosed += 1; },
  };
  const browser = {
    newContext: async () => context,
    close: async () => { browserClosed += 1; },
  };
  const playwright = { chromium: { launch: async () => browser } };

  return {
    playwright,
    page,
    gotoCalls,
    getRoutePattern: () => routePattern,
    getRouteHandler: () => routeHandler,
    counts: () => ({ contextClosed, browserClosed }),
  };
}

describe('GT-S.0 explorer positive control — stubs, stableGoto, and bounded evaluate', () => {
  it('installs third-party stubs, stubs hanging trackers, passes first-party requests, and avoids networkidle', async () => {
    let attempts = 0;
    const harness = makeMockHarness({
      buttonNavigatesTo: `${BASE_URL}next`,
      gotoImpl: async (page, url) => {
        attempts += 1;
        if (attempts === 1) {
          page.emit('console', { type: () => 'error', text: () => 'transient attempt-1 error' });
          page.emit('pageerror', new Error('transient attempt-1 crash'));
          throw new Error('page.goto: net::ERR_CONNECTION_RESET');
        }
        return { status: () => 200, headers: () => ({}) };
      },
    });

    const result = makeRecorder();
    await runWithFakePlaywright(harness.playwright, () => new ExplorerModule().run(result, makeConfig({ maxPages: 1 })));

    assert.equal(harness.getRoutePattern(), '**');
    assert.equal(typeof harness.getRouteHandler(), 'function');

    // Verify captured stub handler intercepts hanging trackers and falls back for first-party requests
    const routeActions = [];
    const sampleReqs = [
      { url: 'https://www.google-analytics.com/analytics.js', type: 'script' },
      { url: 'https://static.hotjar.com/c/hotjar-123.js', type: 'script' },
      { url: `${BASE_URL}app.js`, type: 'script' },
    ];
    for (const r of sampleReqs) {
      const req = { url: () => r.url, resourceType: () => r.type };
      await harness.getRouteHandler()({
        request: () => req,
        fulfill: async (resp) => routeActions.push({ url: r.url, action: 'fulfill', status: resp.status }),
        fallback: async () => routeActions.push({ url: r.url, action: 'fallback' }),
        continue: async () => routeActions.push({ url: r.url, action: 'continue' }),
      }, req);
    }
    assert.deepEqual(routeActions, [
      { url: 'https://www.google-analytics.com/analytics.js', action: 'fulfill', status: 200 },
      { url: 'https://static.hotjar.com/c/hotjar-123.js', action: 'fulfill', status: 200 },
      { url: `${BASE_URL}app.js`, action: 'fallback' },
    ]);

    // Both initial navigation (retried once) and navigate-back used domcontentloaded, never networkidle
    assert.equal(harness.gotoCalls.length, 3);
    for (const call of harness.gotoCalls) {
      assert.equal(call.opts.waitUntil, 'domcontentloaded');
    }

    // Attempt-1 transient console/page errors were rolled back on retry
    assert.equal(result.checks.some((c) => c.name === 'explorer:desktop:console-errors'), false);
    assert.equal(result.checks.some((c) => c.name === 'explorer:desktop:js-errors'), false);
    const summary = result.checks.find((c) => c.name === 'explorer:desktop:summary');
    assert.ok(summary && summary.passed === true);
    assert.deepEqual(harness.counts(), { contextClosed: 1, browserClosed: 1 });
  });

  it('stalled page.evaluate resolves within bounded timeout instead of hanging forever', async () => {
    const harness = makeMockHarness({
      evaluateImpl: () => new Promise(() => {}),
    });

    const startedAt = Date.now();
    const result = makeRecorder();
    await runWithFakePlaywright(
      harness.playwright,
      () => new ExplorerModule().run(result, makeConfig({ pageCallTimeoutMs: 40, retries: 1 })),
    );
    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 1500, `expected bounded timeout, took ${elapsedMs}ms`);
    const pageErr = result.checks.find((c) => c.name === 'explorer:desktop:page-error');
    assert.ok(pageErr && pageErr.passed === false);
    assert.match(String(pageErr.diagnostic || ''), /timed out after 40ms/i);
    const summary = result.checks.find((c) => c.name === 'explorer:desktop:summary');
    assert.ok(summary && summary.passed === false, 'timed-out run must never fake PASSED');
    assert.deepEqual(harness.counts(), { contextClosed: 1, browserClosed: 1 });
  });

  it('stalled el.evaluate in _testElement resolves within bounded timeout as interaction-error', async () => {
    const mod = new ExplorerModule();
    const stalledPage = {
      $: async () => ({ evaluate: () => new Promise(() => {}) }),
    };
    const startedAt = Date.now();
    const outcome = await mod._testElement(
      stalledPage,
      { type: 'link', selector: '#slow-link', description: 'Link: "Slow"' },
      BASE_URL,
      40,
    );
    const elapsedMs = Date.now() - startedAt;

    assert.ok(elapsedMs < 1000, `expected bounded el.evaluate timeout, took ${elapsedMs}ms`);
    assert.equal(outcome.passed, false);
    assert.equal(outcome.errorType, 'interaction-error');
    assert.match(String(outcome.error || ''), /timed out after 40ms/i);
  });

  it('stalled visual page.evaluate rejects with PAGE_CALL_TIMEOUT within bounded deadline', async () => {
    const mod = new ExplorerModule();
    const stalledPage = { evaluate: () => new Promise(() => {}) };
    const startedAt = Date.now();
    await assert.rejects(
      () => mod._checkVisualIssues(stalledPage, BASE_URL, { name: 'desktop' }, makeRecorder(), BASE_URL, 40),
      (err) => err && err.code === 'PAGE_CALL_TIMEOUT' && /explorer\.visual\.overflow/.test(err.message),
    );
    assert.ok(Date.now() - startedAt < 1000);
  });
});

describe('GT-S.0 explorer negative control — clean page, cleanup on errors, honest NOT CHECKED', () => {
  it('clean mocked page produces 0 false findings and closes context & browser cleanly', async () => {
    const harness = makeMockHarness();
    const result = makeRecorder();
    await runWithFakePlaywright(harness.playwright, () => new ExplorerModule().run(result, makeConfig({ stubThirdParty: false })));

    assert.equal(harness.getRouteHandler(), null, 'stubThirdParty: false must be respected');
    assert.equal(result.checks.filter((c) => c.passed === false).length, 0);
    assert.equal(result.checks.filter((c) => c.notChecked === true).length, 0);
    const summary = result.checks.find((c) => c.name === 'explorer:desktop:summary');
    assert.ok(summary && summary.passed === true);
    assert.deepEqual(harness.counts(), { contextClosed: 1, browserClosed: 1 });
  });

  it('closes context and browser cleanly even when newPage throws unexpectedly', async () => {
    const harness = makeMockHarness({ newPageError: new Error('Target page, context or browser has been closed') });
    await assert.rejects(
      () => runWithFakePlaywright(harness.playwright, () => new ExplorerModule().run(makeRecorder(), makeConfig())),
      /Target page, context or browser has been closed/,
    );
    assert.deepEqual(harness.counts(), { contextClosed: 1, browserClosed: 1 });
  });

  it('permanent DNS error fails closed on attempt 1, HTTP 500 is not retried, and HTTP 429 is NOT CHECKED', async () => {
    const dnsHarness = makeMockHarness({
      gotoImpl: async () => { throw new Error('page.goto: net::ERR_NAME_NOT_RESOLVED'); },
    });
    const dnsResult = makeRecorder();
    await runWithFakePlaywright(dnsHarness.playwright, () => new ExplorerModule().run(dnsResult, makeConfig({ retries: 3 })));
    assert.equal(dnsHarness.gotoCalls.length, 1);
    assert.equal(dnsResult.checks.find((c) => c.name === 'explorer:desktop:page-error')?.passed, false);
    assert.deepEqual(dnsHarness.counts(), { contextClosed: 1, browserClosed: 1 });

    const err500Harness = makeMockHarness({
      gotoImpl: async () => ({ status: () => 500, headers: () => ({}) }),
    });
    const err500Result = makeRecorder();
    await runWithFakePlaywright(err500Harness.playwright, () => new ExplorerModule().run(err500Result, makeConfig({ retries: 3 })));
    assert.equal(err500Harness.gotoCalls.length, 1);
    assert.equal(err500Result.checks.find((c) => c.name === 'explorer:desktop:http-error')?.passed, false);
    assert.deepEqual(err500Harness.counts(), { contextClosed: 1, browserClosed: 1 });

    const rlHarness = makeMockHarness({
      gotoImpl: async () => ({ status: () => 429, headers: () => ({}) }),
    });
    const rlResult = makeRecorder();
    await runWithFakePlaywright(rlHarness.playwright, () => new ExplorerModule().run(rlResult, makeConfig({ retries: 3 })));
    const nc = rlResult.checks.filter((c) => c.notChecked === true);
    assert.equal(nc.length, 1);
    assert.equal(nc[0].passed, false);
    assert.match(nc[0].message, /rate-limited/);
    assert.deepEqual(rlHarness.counts(), { contextClosed: 1, browserClosed: 1 });
  });

  it('missing Playwright emits honest NOT CHECKED (passed: false, notChecked: true)', async () => {
    const missingErr = new Error("Cannot find module 'playwright'");
    missingErr.code = 'MODULE_NOT_FOUND';
    const result = makeRecorder();
    await runWithFakePlaywright(missingErr, () => new ExplorerModule().run(result, makeConfig()));

    assert.equal(result.checks.length, 1);
    assert.equal(result.checks[0].passed, false);
    assert.equal(result.checks[0].notChecked, true);
    assert.equal(result.checks[0].severity, 'info');
    assert.match(result.checks[0].message, /Nothing was checked/);
  });
});

describe('GT-S.0 explorer static contract — stability wiring & G11 line cap', () => {
  it('src/modules/explorer.js uses playwright-stability, has 0 raw page.goto/networkidle, and stays <= 637 lines', () => {
    const src = fs.readFileSync(EXPLORER_PATH, 'utf8');
    const lines = src.split('\n');
    const lineCount = src.endsWith('\n') ? lines.length - 1 : lines.length;

    assert.match(src, /require\(['"]\.\.\/core\/playwright-stability['"]\)/);
    assert.match(src, /\binstallThirdPartyStubs\(/);
    assert.match(src, /\bstableGoto\(/);
    assert.match(src, /\bwithPageTimeout\(/);
    assert.doesNotMatch(src, /\bpage\.goto\(/, 'explorer.js must have 0 unguarded raw page.goto() calls');
    assert.doesNotMatch(src, /waitUntil:\s*['"]networkidle['"]/, 'explorer.js must not hardcode hang-prone networkidle');
    assert.ok(lineCount <= 637, `G11 legacy file cap exceeded: ${lineCount} > 637`);

    // Every page.evaluate / el.evaluate call must be guarded by withPageTimeout
    const evalCallLines = lines
      .map((text, idx) => ({ line: idx + 1, text }))
      .filter(({ text }) => /\b(?:page|el)\.evaluate\(/.test(text));
    assert.ok(evalCallLines.length >= 10, `expected >= 10 evaluate calls, found ${evalCallLines.length}`);
    for (const { line, text } of evalCallLines) {
      const prevLine = lines[line - 2] || '';
      const guarded = text.includes('withPageTimeout(') || prevLine.includes('withPageTimeout(');
      assert.ok(guarded, `unguarded evaluate call at explorer.js:${line}: ${text.trim()}`);
    }
  });
});
