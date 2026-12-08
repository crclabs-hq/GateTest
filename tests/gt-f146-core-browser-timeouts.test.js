'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { analyzeUntrustedPageTimeouts } = require('../src/core/untrusted-page-timeout');
const { withPageTimeout, DEFAULT_PAGE_CALL_TIMEOUT_MS } = require('../src/core/playwright-stability');
const { createPlaywrightUrlRenderer } = require('../src/core/url-render-playwright');
const { captureRuntime } = require('../src/core/pci-script-inventory');
const { captureUrlScreenshot } = require('../src/core/screenshot-capture');
const { collectVisualFacts } = require('../src/core/visual-facts');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DNS = { lookup: async () => [{ address: '93.184.216.34', family: 4 }] };
const never = () => new Promise(() => {});

describe('GT-F.146 Part 1 — static AST verification of hardened src/core browser files', () => {
  const TARGET_FILES = [
    'src/core/playwright-stability.js',
    'src/core/url-render-playwright.js',
    'src/core/pci-script-inventory.js',
    'src/core/screenshot-capture.js',
    'src/core/visual-facts.js',
  ];

  for (const rel of TARGET_FILES) {
    it(`${rel} parses cleanly and has zero GT-F.146 findings`, () => {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const res = analyzeUntrustedPageTimeouts(src, { filePath: rel });
      assert.equal(res.checked, true);
      assert.equal(res.unparsed, false);
      assert.equal(res.status, 'passed');
      assert.deepEqual(res.findings, []);
    });
  }

  it('negative control: unhardened fixture with bare page.evaluate and page.content still fires (>= 2)', () => {
    const unhardened = [
      'async function unhardenedScrape(page) {',
      '  const html = await page.content();',
      '  const scripts = await page.evaluate(() => document.scripts.length);',
      '  return { html, scripts };',
      '}',
    ].join('\n');
    const res = analyzeUntrustedPageTimeouts(unhardened, { filePath: 'unhardened.js' });
    assert.equal(res.checked, true);
    assert.equal(res.unparsed, false);
    assert.equal(res.status, 'blocked');
    assert.ok(res.findings.length >= 2, `expected >= 2 findings, got ${res.findings.length}`);
    assert.deepEqual(res.findings.map((f) => f.method), ['content', 'evaluate']);
  });
});

describe('GT-F.146 Part 1 — withPageTimeout runtime control pairs', () => {
  it('exports sensible positive DEFAULT_PAGE_CALL_TIMEOUT_MS and resolves fast promises + thunks', async () => {
    assert.equal(typeof DEFAULT_PAGE_CALL_TIMEOUT_MS, 'number');
    assert.ok(Number.isFinite(DEFAULT_PAGE_CALL_TIMEOUT_MS) && DEFAULT_PAGE_CALL_TIMEOUT_MS > 0);
    assert.equal(await withPageTimeout(Promise.resolve('ok-promise'), 500, 'fast-promise'), 'ok-promise');
    assert.equal(await withPageTimeout(() => Promise.resolve(42), 500, 'fast-thunk'), 42);
    assert.equal(await withPageTimeout(() => 'sync-value', 500, 'sync-thunk'), 'sync-value');
  });

  it('rejects hanging promises with structured PAGE_CALL_TIMEOUT within bounded wall time', async () => {
    const start = Date.now();
    await assert.rejects(
      () => withPageTimeout(() => never(), 35, 'hang-eval'),
      (err) => {
        assert.equal(err.code, 'PAGE_CALL_TIMEOUT');
        assert.equal(err.timeoutMs, 35);
        assert.equal(err.label, 'hang-eval');
        assert.match(err.message, /timed out after 35ms \(hang-eval\)/i);
        return true;
      },
    );
    assert.ok(Date.now() - start < 1000, 'timeout should fire promptly');
  });

  it('suppresses late rejection after timeout with zero unhandledRejection events', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectLater;
      const slow = new Promise((_, rej) => { rejectLater = rej; });
      await assert.rejects(
        () => withPageTimeout(slow, 25, 'late-reject'),
        (err) => err && err.code === 'PAGE_CALL_TIMEOUT',
      );
      rejectLater(new Error('late browser teardown failure'));
      await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('fails closed on invalid timeoutMs (0, negative, Infinity, NaN, null, string) without invoking thunk', async () => {
    let called = 0;
    for (const bad of [0, -1, -50, Infinity, -Infinity, NaN, null, '100']) {
      await assert.rejects(
        () => withPageTimeout(() => { called += 1; return 'nope'; }, bad, 'bad-timeout'),
        (err) => err instanceof RangeError,
        `expected RangeError for ${String(bad)}`,
      );
    }
    assert.equal(called, 0);
  });

  it('rejects cleanly when thunk throws synchronously or promise rejects before deadline', async () => {
    await assert.rejects(
      () => withPageTimeout(() => { throw new Error('sync boom'); }, 500, 'sync-throw'),
      /sync boom/,
    );
    await assert.rejects(
      () => withPageTimeout(() => Promise.reject(new Error('async boom')), 500, 'async-reject'),
      /async boom/,
    );
  });
});

describe('GT-F.146 Part 1 — runtime timeout controls on hardened src/core modules', () => {
  it('url-render-playwright: hanging page.content() returns fail-closed render_timeout and closes browser', async () => {
    const events = [];
    const makePw = (contentFn) => ({
      chromium: {
        launch: async () => ({
          newContext: async () => ({
            on: () => {},
            route: async () => {},
            routeWebSocket: async () => {},
            addInitScript: async () => {},
            newPage: async () => ({
              route: async () => {},
              goto: async () => ({ status: () => 200 }),
              url: () => 'https://app.example.com/page',
              content: contentFn,
            }),
            close: async () => { events.push('context.close'); },
          }),
          close: async () => { events.push('browser.close'); },
        }),
      },
    });

    const hung = await createPlaywrightUrlRenderer({ playwright: makePw(never), _dnsAdapter: PUBLIC_DNS })({
      url: 'https://app.example.com/page',
      timeoutMs: 40,
    });
    assert.deepEqual(hung, { status: 'not_checked', refused: false, reason: 'render_timeout' });
    assert.ok(events.includes('context.close') && events.includes('browser.close'));

    const ok = await createPlaywrightUrlRenderer({
      playwright: makePw(async () => '<html><body>ok</body></html>'),
      _dnsAdapter: PUBLIC_DNS,
    })({ url: 'https://app.example.com/page', timeoutMs: 500 });
    assert.equal(ok.html, '<html><body>ok</body></html>');
  });

  it('pci-script-inventory: hanging page.evaluate() returns { ok: false } and closes browser (plus fast control)', async () => {
    let closed = 0;
    const makePw = (evalFn) => ({
      chromium: {
        launch: async () => ({
          newPage: async () => ({ goto: async () => {}, evaluate: evalFn }),
          close: async () => { closed += 1; },
        }),
      },
    });

    const hung = await captureRuntime('https://pay.example.com/', { hosted: false, playwright: makePw(never), timeoutMs: 40 });
    assert.equal(hung.ok, false);
    assert.match(hung.reason, /timed out/i);
    assert.equal(closed, 1);

    const ok = await captureRuntime('https://pay.example.com/', {
      hosted: false,
      playwright: makePw(async () => [{ src: 'https://pay.example.com/a.js', text: null, integrity: null, crossorigin: null }]),
      timeoutMs: 500,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.scripts.length, 1);
    assert.equal(closed, 2);
  });

  it('screenshot-capture: hanging screenshot rejects with PAGE_CALL_TIMEOUT; hanging fullPage evaluate falls back cleanly', async () => {
    const makePw = ({ screenshotFn, evaluateFn, closed, seenOpts }) => ({
      chromium: {
        launch: async () => ({
          newContext: async () => ({
            newPage: async () => ({
              goto: async () => {},
              addStyleTag: async () => {},
              waitForTimeout: async () => {},
              screenshot: (o) => { if (seenOpts) seenOpts.push(o); return screenshotFn(o); },
              evaluate: evaluateFn,
              close: async () => { closed.page = true; },
            }),
            close: async () => { closed.context = true; },
          }),
          close: async () => { closed.browser = true; },
        }),
      },
    });

    const c1 = { page: false, context: false, browser: false };
    const seenOpts = [];
    await assert.rejects(
      () => captureUrlScreenshot({
        url: 'https://example.com/',
        playwright: makePw({ screenshotFn: never, evaluateFn: async () => ({ w: 1280, h: 900 }), closed: c1, seenOpts }),
        hosted: false,
        waitMs: 0,
        timeoutMs: 40,
      }),
      (err) => err && err.code === 'PAGE_CALL_TIMEOUT',
    );
    assert.equal(seenOpts[0].timeout, 40);
    assert.deepEqual(c1, { page: true, context: true, browser: true });

    const c2 = { page: false, context: false, browser: false };
    const res = await captureUrlScreenshot({
      url: 'https://example.com/',
      playwright: makePw({ screenshotFn: async () => Buffer.from('img'), evaluateFn: never, closed: c2 }),
      hosted: false,
      fullPage: true,
      waitMs: 0,
      timeoutMs: 40,
    });
    assert.equal(res.width, 1280);
    assert.equal(res.height, 900);
    assert.deepEqual(c2, { page: true, context: true, browser: true });
  });

  it('visual-facts: hanging page.evaluate() aborts cleanly after first timeout; fast control collects all regions', async () => {
    const regions = [
      { x: 0, y: 0, width: 20, height: 20 },
      { x: 40, y: 40, width: 20, height: 20 },
      { x: 80, y: 80, width: 20, height: 20 },
    ];
    let hangCalls = 0;
    const start = Date.now();
    const hungFacts = await collectVisualFacts({ evaluate: () => { hangCalls += 1; return never(); } }, regions, { timeoutMs: 35 });
    assert.deepEqual(hungFacts, []);
    assert.equal(hangCalls, 1, 'should break out on timeout instead of hanging for every region');
    assert.ok(Date.now() - start < 500);

    const fastFacts = await collectVisualFacts({ evaluate: async (_fn, r) => ({ region: r, selector: '#ok' }) }, regions, { timeoutMs: 500 });
    assert.equal(fastFacts.length, 3);
    await assert.rejects(() => collectVisualFacts({ evaluate: async () => null }, regions, { timeoutMs: 0 }), RangeError);
  });
});
