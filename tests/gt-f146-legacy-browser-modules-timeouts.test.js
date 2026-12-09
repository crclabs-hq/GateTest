'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { analyzeUntrustedPageTimeouts } = require('../src/core/untrusted-page-timeout');
const InteractiveElementsModule = require('../src/modules/interactive-elements');
const VisualRegressionModule = require('../src/modules/visual-regression');
const AccessibilityModule = require('../src/modules/accessibility');

const ROOT = path.join(__dirname, '..');
const never = () => new Promise(() => {});

describe('GT-F.146 Part 4 — static AST verification of legacy >500L browser modules', () => {
  const TARGET_FILES = [
    'src/modules/interactive-elements.js',
    'src/modules/visual-regression.js',
    'src/modules/accessibility.js',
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

  it('negative control: unwrapped page.evaluate() and page.screenshot() still trigger GT-F.146', () => {
    const unhardened = [
      'async function unhardenedAudit(page) {',
      '  const buf = await page.screenshot({ fullPage: true });',
      '  const data = await page.evaluate(() => document.body.innerHTML.length);',
      '  return { buf, data };',
      '}',
    ].join('\n');
    const res = analyzeUntrustedPageTimeouts(unhardened, { filePath: 'unhardened-legacy.js' });
    assert.equal(res.checked, true);
    assert.equal(res.unparsed, false);
    assert.equal(res.status, 'blocked');
    assert.equal(res.findings.length, 2);
    assert.deepEqual(res.findings.map((f) => f.ruleId), [
      'reliability:untrusted-page-no-timeout',
      'reliability:untrusted-page-eval-no-deadline',
    ]);
    assert.deepEqual(res.findings.map((f) => f.method), ['screenshot', 'evaluate']);
  });
});

describe('GT-F.146 Part 4 — InteractiveElementsModule runtime timeout controls', () => {
  it('_boundedScroll aborts promptly on first hung evaluate; fast control completes all steps', async () => {
    const mod = new InteractiveElementsModule();
    let hungCalls = 0;
    const start = Date.now();
    await mod._boundedScroll({
      evaluate: () => { hungCalls += 1; return never(); },
      waitForTimeout: async () => {},
    }, 3, 35);
    assert.equal(hungCalls, 1, 'should break out on first scroll timeout instead of hanging for every step');
    assert.ok(Date.now() - start < 500, 'bounded scroll timeout should finish promptly');

    let fastCalls = 0;
    await mod._boundedScroll({
      evaluate: async () => { fastCalls += 1; },
      waitForTimeout: async () => {},
    }, 3, 500);
    assert.equal(fastCalls, 4, '3 scroll steps + 1 scrollTo(0, 0) reset');

    await assert.rejects(
      () => mod._boundedScroll({ evaluate: async () => {}, waitForTimeout: async () => {} }, 1, 0),
      RangeError,
    );
  });

  it('_discover rejects hung evaluate with PAGE_CALL_TIMEOUT and _crawl records honest not-checked', async () => {
    const mod = new InteractiveElementsModule();
    const start = Date.now();
    await assert.rejects(
      () => mod._discover({ evaluate: never }, 'https://example.com/', 35),
      (err) => err && err.code === 'PAGE_CALL_TIMEOUT' && err.label === 'interactiveElements.discover',
    );
    assert.ok(Date.now() - start < 500);

    const ok = await mod._discover({ evaluate: async () => ({ links: [{ href: '/a' }], buttons: [] }) }, 'https://example.com/', 500);
    assert.equal(ok.links.length, 1);

    const hungBrowser = {
      newContext: async () => ({
        newPage: async () => ({
          goto: async () => ({ status: () => 200 }),
          title: async () => 'Example',
          evaluate: never,
          waitForTimeout: async () => {},
        }),
        close: async () => {},
      }),
    };
    const stats = await mod._crawl(hungBrowser, 'https://example.com/', { scrollSteps: 0, pageCallTimeout: 35 });
    assert.equal(stats.pagesVisited, 0);
    assert.equal(stats.pageErrors.length, 1);
    assert.match(stats.pageErrors[0].error, /timed out after 35ms/i);

    const checks = [];
    mod._report({ addCheck: (name, passed, details) => checks.push({ name, passed, ...details }) }, stats, 'https://example.com/');
    assert.ok(checks.some((c) => c.name === 'interactiveElements:not-checked' && c.notChecked === true));
    assert.ok(!checks.some((c) => c.name === 'interactive-elements:broken-links'));
  });

  it('_checkButtons bounds hung page.evaluate as buttonError (never deadButton) and helper probes resolve fast', async () => {
    const mod = new InteractiveElementsModule();
    const stats = { buttonsChecked: 0, deadButtons: [], hoverOnlyButtons: [], buttonErrors: [], skippedDestructive: [] };
    let evalCalls = 0;
    const hungPage = {
      locator: () => ({ first: () => ({ click: async () => {}, evaluate: never }), nth: () => ({ click: async () => {}, evaluate: never }) }),
      url: () => 'https://example.com/',
      evaluate: () => { evalCalls += 1; return never(); },
      on: () => {},
      removeListener: () => {},
      waitForTimeout: async () => {},
      keyboard: { press: async () => {} },
      goto: async () => {},
    };

    const start = Date.now();
    await mod._checkButtons(
      hungPage,
      [{ selector: 'button-idx-1', nthFallback: 1, text: 'Apply', description: 'button: "Apply"' }],
      'https://example.com/',
      35,
      stats,
    );
    assert.ok(Date.now() - start < 800, 'button check on hung page should fail fast');
    assert.equal(stats.deadButtons.length, 0, 'hung page must not misclassify button as dead');
    assert.equal(stats.buttonErrors.length, 1);
    assert.match(stats.buttonErrors[0].error, /timed out after 35ms/i);
    assert.ok(evalCalls >= 1);

    assert.equal(await mod._readRootState({ evaluate: never }, 25), '__gone__');
    assert.equal(await mod._countModals({ evaluate: never }, 25), 0);
    assert.equal(await mod._readSelfState({ evaluate: never }, 25), '__gone__');
  });
});

describe('GT-F.146 Part 4 — VisualRegressionModule runtime timeout controls', () => {
  it('_captureScreenshot rejects hung screenshot with PAGE_CALL_TIMEOUT and closes page + context', async () => {
    const mod = new VisualRegressionModule();
    const closed = { page: false, context: false };
    const seenOpts = [];
    const makeBrowser = ({ screenshotFn, evaluateFn = async () => {} }) => ({
      newContext: async () => ({
        newPage: async () => ({
          goto: async () => ({ status: () => 200 }),
          title: async () => 'Home',
          addStyleTag: async () => {},
          waitForTimeout: async () => {},
          evaluate: evaluateFn,
          screenshot: (opts) => { seenOpts.push(opts); return screenshotFn(opts); },
          close: async () => { closed.page = true; },
        }),
        close: async () => { closed.context = true; },
      }),
    });

    const start = Date.now();
    await assert.rejects(
      () => mod._captureScreenshot(makeBrowser({ screenshotFn: never }), 'https://example.com', '/', { width: 100, height: 100 }, 0, [], false, 35),
      (err) => err && err.code === 'PAGE_CALL_TIMEOUT' && err.label === 'visualRegression.page.screenshot',
    );
    assert.ok(Date.now() - start < 500);
    assert.deepEqual(seenOpts[0], { fullPage: true, timeout: 35 });
    assert.deepEqual(closed, { page: true, context: true });

    // Hung _maskDynamicTextContent is best-effort and bounded, allowing screenshot capture to proceed.
    const maskStart = Date.now();
    const buf = await mod._captureScreenshot(
      makeBrowser({ screenshotFn: async () => Buffer.from('png-ok'), evaluateFn: never }),
      'https://example.com', '/', { width: 100, height: 100 }, 0, [], true, 35,
    );
    assert.ok(Date.now() - maskStart < 500);
    assert.equal(buf.toString(), 'png-ok');

    await assert.rejects(
      () => mod._maskDynamicTextContent({ evaluate: never }, 25),
      (err) => err && err.code === 'PAGE_CALL_TIMEOUT' && err.label === 'visualRegression.maskDynamicTextContent',
    );
  });

  it('_checkRoute records warning check promptly when screenshot hangs under moduleCfg.timeoutMs', async () => {
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f146-vr-'));
    try {
      const mod = new VisualRegressionModule();
      const fakeBrowser = {
        newContext: async () => ({
          newPage: async () => ({
            goto: async () => ({ status: () => 200 }),
            title: async () => 'Home',
            addStyleTag: async () => {},
            waitForTimeout: async () => {},
            evaluate: async () => {},
            screenshot: never,
            close: async () => {},
          }),
          close: async () => {},
        }),
      };
      const checks = [];
      const start = Date.now();
      await mod._checkRoute({
        browser: fakeBrowser,
        baseUrl: 'https://example.com',
        route: '/',
        viewport: { name: 'desktop', width: 100, height: 100 },
        platform: 'example',
        baselineDir: tmpdir,
        threshold: 5,
        waitMs: 0,
        maskSelectors: [],
        moduleCfg: { timeoutMs: 35, autoMaskDynamicContent: false },
        result: { addCheck: (name, passed, details) => checks.push({ name, passed, details }) },
      });
      assert.ok(Date.now() - start < 500);
      assert.equal(checks.length, 1);
      assert.equal(checks[0].passed, false);
      assert.equal(checks[0].details.severity, 'warning');
      assert.match(String(checks[0].details.diagnostic || checks[0].details.message), /timed out after 35ms/i);
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  });
});

describe('GT-F.146 Part 4 — AccessibilityModule._checkLiveContrast runtime timeout controls', () => {
  it('hung page.evaluate records honest notChecked warning and closes browser; fast control passes', async () => {
    const mod = new AccessibilityModule();
    let closedCount = 0;
    const makePw = (evaluateFn) => ({
      chromium: {
        launch: async () => ({
          newPage: async () => ({ goto: async () => {}, evaluate: evaluateFn }),
          close: async () => { closedCount += 1; },
        }),
      },
    });

    const hungChecks = [];
    const start = Date.now();
    await mod._checkLiveContrast(
      { url: 'https://example.com/', timeoutMs: 35, playwright: makePw(never) },
      { addCheck: (name, passed, details) => hungChecks.push({ name, passed, details }) },
    );
    assert.ok(Date.now() - start < 500, 'live contrast check should fail fast on hung page.evaluate');
    assert.equal(closedCount, 1, 'browser must be closed even when evaluate times out');
    assert.equal(hungChecks.length, 1);
    assert.equal(hungChecks[0].name, 'a11y:contrast-live');
    assert.equal(hungChecks[0].passed, false);
    assert.equal(hungChecks[0].details.notChecked, true);
    assert.match(String(hungChecks[0].details.diagnostic || ''), /timed out after 35ms/i);

    const fastChecks = [];
    await mod._checkLiveContrast(
      {
        url: 'https://example.com/',
        timeoutMs: 500,
        playwright: makePw(async () => [
          { descriptor: 'p', shortText: 'Hello', color: 'rgb(0, 0, 0)', bgColor: 'rgb(255, 255, 255)', fontSize: 16, fontWeight: 400 },
        ]),
      },
      { addCheck: (name, passed, details) => fastChecks.push({ name, passed, details }) },
    );
    assert.equal(closedCount, 2);
    assert.equal(fastChecks.length, 1);
    assert.equal(fastChecks[0].name, 'a11y:contrast-live');
    assert.equal(fastChecks[0].passed, true);
    assert.match(fastChecks[0].details.message, /1 elements inspected/);
  });
});
