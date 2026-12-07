'use strict';

// One table pins what every live module reports for a start URL that fails
// (the table is also at the top of src/modules/live-access.js):
//   module x { 500, plain 403, CDN 403 with no challenge signal, CDN 503, connection
//   refused, 429, 403 + cf-mitigated, 403 + CDN server + "Just a moment" title,
//   200 titled "Access Denied Policy" }  ->  finding | NOT CHECKED | judged normally.
// Real local HTTP servers and a real browser. Without one the cases skip with
// the reason locally — or FAIL under GATETEST_REQUIRE_BROWSER=1 as CI runs
// them (tests/helpers/browser.js).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { makeTempDir } = require('./helpers/tmp-dir');
const { browserUnavailable } = require('./helpers/browser');
const { serve, refusedUrl, launchBrowser, closeServers } = require('./helpers/live-fixture');

const RuntimeErrorsModule = require('../src/modules/runtime-errors');
const ExplorerModule = require('../src/modules/explorer');
const ChaosModule = require('../src/modules/chaos');
const MobileRenderingModule = require('../src/modules/mobile-rendering');
const PerformanceBudgetModule = require('../src/modules/performance-budget');
const VisualRegressionModule = require('../src/modules/visual-regression');
const ConsoleErrorsModule = require('../src/modules/console-errors');
const FormTestingModule = require('../src/modules/form-testing');
const DesignSystemComplianceModule = require('../src/modules/design-system-compliance');
const InteractiveElementsModule = require('../src/modules/interactive-elements');

const F = 'finding';
const N = 'nc';
const J = 'judged';
const CASES = ['e500', 'p403', 'c403', 'c503', 'refused', 'l429', 'ch403', 'chTitle', 'denied200'];
const BLOCKED = new Set(['l429', 'ch403', 'chTitle']);

// module -> expected outcome per case (CASES order)
const TABLE = {
  runtimeErrors:       [F, F, F, F, F, N, N, N, J],
  explorer:            [F, F, F, F, F, N, N, N, J],
  chaos:               [J, J, J, J, J, N, N, N, J], // down / erroring: judged by the chaos tests themselves
  mobileRendering:     [J, J, J, J, F, N, N, N, J], // an error page is measured as before; a load error is a warning
  performanceBudget:   [J, J, J, J, F, N, N, N, J],
  visualRegression:    [J, J, J, J, F, N, N, N, J],
  consoleErrors:       [F, F, F, F, N, N, N, N, J], // the console errors main recorded from the error page; refused: silent on main
  formTesting:         [N, N, N, N, N, N, N, N, J],
  designSystemCompliance: [N, N, N, N, N, N, N, N, J],
  interactiveElements: [N, N, N, N, N, N, N, N, J],
};

const urls = {};
let env = null;
const realLoad = Module._load;

before(async () => {
  env = await launchBrowser();
  for (const c of CASES) urls[c] = c === 'refused' ? await refusedUrl() : await serve(c);
  if (env.skipReason) return;
  const shared = { newContext: (...a) => env.browser.newContext(...a), close: async () => {} };
  const fakePlaywright = { chromium: { launch: async () => shared } };
  Module._load = function (request, ...rest) { return request === 'playwright' ? fakePlaywright : realLoad.call(this, request, ...rest); };
});
after(async () => {
  Module._load = realLoad;
  if (env && env.browser) await env.browser.close();
  closeServers();
});

const rec = () => ({ checks: [], addCheck(name, passed, meta) { this.checks.push({ name, passed, ...(meta || {}) }); } });
const ncOf = (r) => r.checks.filter((c) => c.notChecked === true);
const failing = (r, re) => r.checks.filter((c) => c.passed === false && !c.notChecked && c.severity !== 'info' && (!re || re.test(c.name)));

// each driver returns a recorder holding what the module reported for one URL
const DRIVERS = {
  async runtimeErrors(url) {
    const m = new RuntimeErrorsModule(); const r = rec();
    m._reportCaptured(r, await m._captureRuntime(env.browser, url, { memoryCheckMs: 0, timeoutMs: 8000 }), url);
    return r;
  },
  async explorer(url) {
    const r = rec();
    const cfg = {
      getModuleConfig: () => ({ url, maxPages: 1, timeout: 8000, viewports: [{ width: 800, height: 600, name: 'desktop' }] }),
      get: () => undefined,
      projectRoot: makeTempDir('gt-nc-table-explorer-'),
    };
    await new ExplorerModule().run(r, cfg);
    return r;
  },
  async chaos(url) {
    const r = rec();
    const why = await new ChaosModule()._preflight(env.browser, url);
    if (why) r.addCheck('chaos:not-checked', false, { notChecked: true, severity: 'info', message: why });
    return r;
  },
  async mobileRendering(url) {
    const m = new MobileRenderingModule(); const r = rec();
    const stats = { overflow: [], clipped: [], tinyText: [], exempted: [], pageErrors: [], refused: [], pagesChecked: 0 };
    await m._checkOne({ browser: env.browser, baseUrl: url, route: '', viewport: { name: 'iphone', width: 390, height: 844 }, minFontPx: 1, waitMs: 0, timeout: 8000, stats });
    m._report(r, stats, url);
    return r;
  },
  async performanceBudget(url) {
    const r = rec();
    const budgets = { ttfbMs: 1e9, lcpMs: 1e9, clsScore: 1e9, pageWeightBytes: 1e12 };
    await new PerformanceBudgetModule()._checkRoute({ browser: env.browser, baseUrl: url, route: '', runs: 1, budgets, timeout: 8000, result: r });
    return r;
  },
  async visualRegression(url) {
    const r = rec(); const m = new VisualRegressionModule();
    try {
      await m._captureScreenshot(env.browser, url, '', { name: 'd', width: 800, height: 600 }, 0, [], false);
    } catch (err) {
      if (err.refused) m._notChecked(r, err.message);
      else r.addCheck('visual-regression:capture', false, { severity: 'warning', message: `Could not capture screenshot: ${err.message}` });
    }
    return r;
  },
  async consoleErrors(url) {
    const m = new ConsoleErrorsModule(); const r = rec();
    m._report(r, await m._crawl(env.browser, url, { maxPages: 1, timeout: 8000, waitMs: 0 }), url);
    return r;
  },
  async formTesting(url) {
    const m = new FormTestingModule(); const r = rec();
    m._report(r, await m._crawl(env.browser, url, { maxPages: 1, timeout: 8000, waitMs: 0 }), url);
    return r;
  },
  async designSystemCompliance(url) {
    const m = new DesignSystemComplianceModule(); const r = rec();
    m._report(r, await m._crawl(env.browser, url, { maxPages: 1, timeout: 8000 }), url, {});
    return r;
  },
  async interactiveElements(url) {
    const m = new InteractiveElementsModule(); const r = rec();
    m._report(r, await m._crawl(env.browser, url, { maxPages: 1, timeout: 8000, httpTimeout: 3000, scrollSteps: 0 }), url);
    return r;
  },
};

// Explorer's own exploration findings on a tiny page are not the subject here: only a failed load is.
const FINDING_RE = { explorer: /explorer:[a-z]+:(http-error|page-error)/ };

function kindOf(module, r) {
  if (ncOf(r).length > 0) return N;
  return failing(r, FINDING_RE[module]).length > 0 ? F : J;
}

for (const [module, expected] of Object.entries(TABLE)) {
  test(`${module}: failing start URL -> ${CASES.map((c, i) => `${c}=${expected[i]}`).join(' ')}`, { timeout: 45000 }, async (t) => {
    if (env.skipReason) return browserUnavailable(t, env.skipReason);
    const outcomes = await Promise.all(CASES.map(async (c) => ({ c, r: await DRIVERS[module](urls[c]) })));
    for (const { c, r } of outcomes) {
      const want = expected[CASES.indexOf(c)];
      const got = kindOf(module, r);
      assert.equal(got, want, `${module} on ${c}: wanted ${want}, got ${got} (${JSON.stringify(r.checks.map((x) => [x.name, x.passed, x.severity, x.notChecked]))})`);
      if (got === N) {
        const msg = ncOf(r)[0].message;
        if (BLOCKED.has(c)) assert.match(msg, /rate-limited|bot challenge/, `${module} on ${c}: a refusal names itself`);
        else if (['consoleErrors', 'formTesting', 'designSystemCompliance'].includes(module)) {
          assert.match(msg, /the start page did not load/, `${module} on ${c}`);
          if (c === 'e500') assert.match(msg, /HTTP 500/);
          if (c === 'refused') {
            assert.doesNotMatch(msg, /ERR_CONNECTION_REFUSED/, 'the browser error text is not part of the sentence');
            assert.match(ncOf(r)[0].diagnostic, /ERR_CONNECTION_REFUSED/);
          }
        }
      }
    }
  });
}
