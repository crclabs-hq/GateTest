'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { analyzeUntrustedPageTimeouts } = require('../src/core/untrusted-page-timeout');
const { crawlWithBrowser } = require('../src/modules/live-crawler-browser-engine');
const ChaosModule = require('../src/modules/chaos');
const FormTestingModule = require('../src/modules/form-testing');
const MobileRenderingModule = require('../src/modules/mobile-rendering');
const PerformanceBudgetModule = require('../src/modules/performance-budget');
const RuntimeErrorsModule = require('../src/modules/runtime-errors');

const ROOT = path.join(__dirname, '..');
const never = () => new Promise(() => {});

const TARGET_MODULES = [
  'src/modules/live-crawler-browser-engine.js',
  'src/modules/chaos.js',
  'src/modules/form-testing.js',
  'src/modules/mobile-rendering.js',
  'src/modules/performance-budget.js',
  'src/modules/runtime-errors.js',
];

describe('GT-F.146 Part 3 — static AST verification of 6 hardened browser modules', () => {
  for (const rel of TARGET_MODULES) {
    it(`${rel} parses cleanly, imports canonical withPageTimeout, and has zero GT-F.146 findings`, () => {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /withPageTimeout[\s\S]*require\(['"]\.\.\/core\/playwright-stability['"]\)/);
      const res = analyzeUntrustedPageTimeouts(src, { filePath: rel });
      assert.equal(res.checked, true);
      assert.equal(res.unparsed, false);
      assert.equal(res.status, 'passed');
      assert.deepEqual(res.findings, []);
    });
  }

  it('negative control: unhardened fixture with bare page.evaluate and page.content still produces >= 2 findings', () => {
    const unhardened = [
      'async function unhardenedScan(page) {',
      '  const html = await page.content();',
      '  const links = await page.evaluate(() => document.querySelectorAll("a").length);',
      '  return { html, links };',
      '}',
    ].join('\n');
    const res = analyzeUntrustedPageTimeouts(unhardened, { filePath: 'unhardened-module.js' });
    assert.equal(res.checked, true);
    assert.equal(res.unparsed, false);
    assert.equal(res.status, 'blocked');
    assert.ok(res.findings.length >= 2, `expected >= 2 findings, got ${res.findings.length}`);
    assert.deepEqual(res.findings.map((f) => f.method), ['content', 'evaluate']);
  });
});

describe('GT-F.146 Part 3 — runtime hung-page timeout controls across all 6 browser modules', () => {
  it('live-crawler-browser-engine: hanging page.content() and page.evaluate() time out in <500ms and record timedOutPages', async () => {
    const runCase = async ({ contentFn, evaluateFn }) => {
      let browserClosed = false;
      const page = {
        on: () => {},
        route: async () => {},
        goto: async () => ({ status: () => 200, request: () => ({ timing: () => ({ responseStart: 5 }) }), headers: () => ({}) }),
        url: () => 'http://127.0.0.1:4123/',
        title: async () => 'Hung Page',
        content: contentFn,
        evaluate: evaluateFn,
      };
      const playwright = {
        chromium: {
          launch: async () => ({
            newContext: async () => ({ newPage: async () => page, route: async () => {}, addCookies: async () => {} }),
            close: async () => { browserClosed = true; },
          }),
        },
      };
      const ctx = {
        baseUrl: 'http://127.0.0.1:4123/', maxPages: 2, timeout: 500, pageTimeout: 40,
        gotoRetries: 1, gotoBackoffMs: 1, checkExternal: false,
        visited: new Set(), pages: [], errors: [], brokenLinks: [], brokenImages: [],
        queue: ['http://127.0.0.1:4123/'], redirects: [], timedOutPages: [], rateLimited: [], guard: null,
      };
      const start = Date.now();
      await crawlWithBrowser(playwright, ctx);
      return { elapsed: Date.now() - start, ctx, browserClosed };
    };

    const hungContent = await runCase({ contentFn: never, evaluateFn: async () => '' });
    assert.ok(hungContent.elapsed < 500, `hung content took ${hungContent.elapsed}ms`);
    assert.equal(hungContent.ctx.timedOutPages.length, 1);
    assert.equal(hungContent.ctx.errors.length, 0);
    assert.equal(hungContent.browserClosed, true);

    const hungEval = await runCase({
      contentFn: async () => '<html><body>ok</body></html>',
      evaluateFn: (fn) => (String(fn).includes('canonical') ? Promise.resolve(null) : never()),
    });
    assert.ok(hungEval.elapsed < 500, `hung evaluate took ${hungEval.elapsed}ms`);
    assert.equal(hungEval.ctx.pages.length, 0, 'hung post-canonical evaluate must not double-count url in pages');
    assert.equal(hungEval.ctx.timedOutPages.length, 1);
    assert.match(hungEval.ctx.timedOutPages[0].message, /budget 40ms/);
    assert.equal(hungEval.ctx.errors.length, 0);
    assert.equal(hungEval.browserClosed, true);
  });

  it('chaos: hanging page.evaluate() in _testSlowNetwork and _testMissingResources fails cleanly in <500ms', async () => {
    const mod = new ChaosModule();
    let closedCount = 0;
    const makeBrowser = () => ({
      newContext: async () => ({
        newPage: async () => ({
          route: async () => {},
          context: () => ({ newCDPSession: async () => ({ send: async () => {} }) }),
          goto: async () => ({ status: () => 200 }),
          waitForTimeout: async () => {},
          evaluate: never,
        }),
        close: async () => { closedCount += 1; },
      }),
    });

    const slowChecks = [];
    const t0 = Date.now();
    await mod._testSlowNetwork(makeBrowser(), 'http://127.0.0.1:4123/', { addCheck: (n, p, m) => slowChecks.push({ n, p, m }) }, { timeoutMs: 40 });
    assert.ok(Date.now() - t0 < 500);
    assert.equal(slowChecks.some((c) => c.n === 'chaos:slow-network' && c.p === false), true);
    assert.equal(slowChecks.some((c) => c.n === 'chaos:slow-network' && c.p === true), false);

    const cssChecks = [];
    const t1 = Date.now();
    await mod._testMissingResources(makeBrowser(), 'http://127.0.0.1:4123/', { addCheck: (n, p, m) => cssChecks.push({ n, p, m }) }, { timeoutMs: 40 });
    assert.ok(Date.now() - t1 < 500);
    assert.equal(cssChecks.some((c) => c.n === 'chaos:no-css' && c.p === false), true);
    assert.equal(closedCount, 2);
  });

  it('form-testing: bounds pre/post-submit hangs without false pass and handles _discoverForms timeout in _crawl', async () => {
    const mod = new FormTestingModule();
    const start = Date.now();
    await assert.rejects(() => mod._discoverForms({ evaluate: never }, 40), (e) => e && e.code === 'PAGE_CALL_TIMEOUT');
    assert.ok(Date.now() - start < 500);

    const loc = () => ({ nth: loc, locator: loc, first: loc, fill: async () => {}, check: async () => {}, selectOption: async () => {}, click: async () => {} });
    const makeStats = () => ({ formsChecked: 0, silentFailures: [], submitErrors: [], possibleErrors: [], successes: [], skippedPayment: [], skippedAuth: [], skippedCaptcha: [], skippedDestructive: [] });
    const form = { index: 0, fields: [{ type: 'email', name: 'email', id: '', placeholder: '', autocomplete: '' }], hasPassword: false, paymentShaped: false, captchaPresent: false, submitText: 'Send', hasSubmit: true };

    const preStats = makeStats();
    const t1 = Date.now();
    await mod._checkForm({
      page: { locator: loc, url: () => 'https://example.com/c', goto: async () => {}, on: () => {}, removeListener: () => {}, waitForTimeout: async () => {}, evaluate: never },
      pageUrl: 'https://example.com/c', form, waitMs: 0, timeout: 30, stats: preStats,
    });
    assert.ok(Date.now() - t1 < 500);
    assert.equal(preStats.successes.length, 0);
    assert.equal(preStats.silentFailures.length, 0);
    assert.equal(preStats.submitErrors.length, 1);

    let evalCalls = 0;
    const postStats = makeStats();
    const t2 = Date.now();
    await mod._checkForm({
      page: { locator: loc, url: () => 'https://example.com/c', goto: async () => {}, on: () => {}, removeListener: () => {}, waitForTimeout: async () => {}, evaluate: () => (++evalCalls === 1 ? Promise.resolve(5000) : never()) },
      pageUrl: 'https://example.com/c', form, waitMs: 0, timeout: 30, stats: postStats,
    });
    assert.ok(Date.now() - t2 < 500);
    assert.equal(postStats.successes.length, 0, 'post-submit timeout must never record a false pass');
    assert.equal(postStats.silentFailures.length, 0);
    assert.equal(postStats.submitErrors.length, 1);

    let currentUrl = 'https://example.com/';
    const crawlBrowser = {
      newContext: async () => ({
        newPage: async () => ({
          goto: async (u) => { currentUrl = u; return { status: () => 200, headers: () => ({}) }; },
          title: async () => 'OK',
          locator: (sel) => ({
            evaluateAll: async () => (sel === 'a[href]' && currentUrl === 'https://example.com/' ? ['https://example.com/ok'] : []),
          }),
          evaluate: () => (currentUrl === 'https://example.com/' ? never() : Promise.resolve([])),
        }),
        close: async () => {},
      }),
    };
    const t3 = Date.now();
    const crawlStats = await mod._crawl(crawlBrowser, 'https://example.com/', { maxPages: 3, waitMs: 0, timeout: 40 });
    assert.ok(Date.now() - t3 < 500);
    assert.equal(crawlStats.pagesLoaded, 1, 'hung start page must not inflate pagesLoaded; queued /ok still completes');
    assert.equal(crawlStats.submitErrors.length, 1);
    assert.match(crawlStats.start?.error || '', /timed out/i);
  });

  it('mobile-rendering: hanging page.evaluate() records pageErrors in <500ms without falsely incrementing pagesChecked', async () => {
    const mod = new MobileRenderingModule();
    let pageClosed = false;
    let ctxClosed = false;
    const browser = {
      newContext: async () => ({
        newPage: async () => ({
          goto: async () => ({ status: () => 200, headers: () => ({}) }),
          title: async () => 'OK',
          waitForTimeout: async () => {},
          evaluate: never,
          close: async () => { pageClosed = true; },
        }),
        close: async () => { ctxClosed = true; },
      }),
    };
    const stats = { overflow: [], clipped: [], tinyText: [], exempted: [], pageErrors: [], refused: [], pagesChecked: 0 };
    const start = Date.now();
    await mod._checkOne({ browser, baseUrl: 'https://example.com', route: '/', viewport: { name: 'iphone', width: 390, height: 844 }, minFontPx: 10, waitMs: 0, timeout: 40, stats });
    assert.ok(Date.now() - start < 500);
    assert.equal(stats.pagesChecked, 0);
    assert.equal(stats.pageErrors.length, 1);
    assert.match(stats.pageErrors[0].error, /timed out/i);
    assert.equal(pageClosed && ctxClosed, true);
  });

  it('performance-budget & runtime-errors: hanging page.evaluate() terminates in <500ms with clean fallback/cleanup', async () => {
    const perfMod = new PerformanceBudgetModule();
    let perfClosed = 0;
    const perfBrowser = {
      newContext: async () => ({
        newPage: async () => ({
          on: () => {}, addInitScript: async () => {},
          goto: async () => ({ status: () => 200, headers: () => ({}) }),
          title: async () => 'OK', waitForTimeout: async () => {}, evaluate: never,
          close: async () => { perfClosed += 1; },
        }),
        close: async () => { perfClosed += 1; },
      }),
    };
    const t0 = Date.now();
    await assert.rejects(
      () => perfMod._measureOnce(perfBrowser, 'https://example.com/', 40),
      (err) => err && err.code === 'PAGE_CALL_TIMEOUT',
    );
    assert.ok(Date.now() - t0 < 500);
    assert.equal(perfClosed, 2);

    const rtMod = new RuntimeErrorsModule();
    const t1 = Date.now();
    const leak = await rtMod._checkIdleMemoryGrowth({ evaluate: never, waitForTimeout: async () => {} }, { timeoutMs: 40, memoryCheckMs: 0 });
    assert.ok(Date.now() - t1 < 500);
    assert.equal(leak, null);

    // Invalid/zero timeout config sanitizes to positive default rather than crashing fast pages
    const fastLeak = await rtMod._checkIdleMemoryGrowth({ evaluate: async () => null, waitForTimeout: async () => {} }, { timeoutMs: 0 });
    assert.equal(fastLeak, null);
  });
});
