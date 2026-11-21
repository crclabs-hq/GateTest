'use strict';

// The free website scan's result page tells the truth about what did not run
// (walk of 2026-11-21): no server path or tool name reaches a customer, a missing
// browser is said once as NOT CHECKED, one grade is shown, titles are the finding's own,
// and the box's missing browser is a doctor check and a health note.
// Every rule has its control: the clean case that must stay quiet.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { installTsRequire } = require('./helpers/route-harness');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const APP = path.join(WEB, 'app');
const LIB = path.join(APP, 'lib');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));

// The exact text production printed to customers, ten times, on 2026-11-21.
const RAW_BROWSER = "Browser launch failed (browserType.launch: Executable doesn't exist at /var/lib/gatetest/.cache/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-linux64/chrome-headless-shell\n"
  + 'Looks like Playwright Test or Playwright was just installed or updated. Please run the following command to download new browsers: npx playwright install) — environment likely lacks chromium binaries.';
const RAW_HOSTED = 'performance NOT run: hosted scans never execute anything from the scanned repository (builds a project). It runs where you run it yourself: the CLI or the GitHub Action.';
const FORBIDDEN = /(\/var\/|\/opt\/|\/home\/|ms-playwright|playwright|\bnpx\b|\bnpm\b|node_modules|executable doesn't exist|scanned repository)/i;

const saved = {};
let React, render, coverage, paused, focus;
before(() => {
  installTsRequire();
  for (const ext of ['.ts', '.tsx']) {
    saved[ext] = Module._extensions[ext];
    Module._extensions[ext] = (mod, filename) => {
      const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
        fileName: filename,
      });
      mod._compile(outputText, filename);
    };
  }
  React = require(path.join(WEB, 'node_modules', 'react'));
  ({ renderToStaticMarkup: render } = require(path.join(WEB, 'node_modules', 'react-dom', 'server')));
  coverage = require(path.join(APP, 'components', 'url-scan-flow-coverage.tsx'));
  paused = require(path.join(APP, 'components', 'url-scan-flow-paused.tsx'));
  focus = require(path.join(APP, 'components', 'FocusScanLink.tsx'));
});
after(() => {
  for (const ext of ['.ts', '.tsx']) {
    if (saved[ext]) Module._extensions[ext] = saved[ext];
    else delete Module._extensions[ext];
  }
});

const reason = require(path.join(LIB, 'not-checked-reason.js'));
const health = require(path.join(LIB, 'health-score.js'));
const events = require(path.join(LIB, 'scan-stream-events.js'));
const gradeCov = require(path.join(LIB, 'site-grade-coverage.js'));
const { ownTitle, translateFinding } = require(path.join(LIB, 'scan-finding-translate.js'));
const modules = require(path.join(LIB, 'web-scan-modules.js'));

const nc = (message) => ({ name: 'x:not-checked', passed: true, notChecked: true, message });
const browserModules = ['runtimeErrors', 'consoleErrors', 'formTesting', 'interactiveElements', 'mobileRendering', 'performanceBudget', 'visualRegression', 'designSystemCompliance'];

describe('a raw internal reason never reaches a customer (defect 1a)', () => {
  it('POSITIVE CONTROL: the production string really contains a path, the tool name and the command', () => {
    assert.match(RAW_BROWSER, /\/var\/lib\/gatetest/);
    assert.match(RAW_BROWSER, /playwright/i);
    assert.match(RAW_BROWSER, /npx/);
  });

  it('the browser case becomes one plain sentence', () => {
    assert.equal(reason.customerSafeReason(RAW_BROWSER), reason.BROWSER_NOT_RUN);
    assert.doesNotMatch(reason.BROWSER_NOT_RUN, FORBIDDEN);
  });

  it('the hosted "scanned repository" wording becomes website wording', () => {
    const out = reason.customerSafeReason(RAW_HOSTED);
    assert.equal(out, reason.NEEDS_SOURCE);
    assert.doesNotMatch(out, /repository|CLI|Action/);
  });

  it('any other leaky reason is generic; the raw text goes to the server log only', () => {
    assert.equal(reason.customerSafeReason('failed at /opt/gatetest/website/x.js: ECONNRESET'), reason.GENERIC);
    const logged = [];
    const orig = console.warn; console.warn = (...a) => logged.push(a.join(' '));
    try { reason.redactModuleReason(RAW_BROWSER, 'runtimeErrors'); } finally { console.warn = orig; }
    assert.equal(logged.length, 1);
    assert.match(logged[0], /runtimeErrors/);
    assert.match(logged[0], /ms-playwright/);
  });

  it('CONTROL: a plain, safe reason passes through unchanged and is not logged', () => {
    const logged = [];
    const orig = console.warn; console.warn = (...a) => logged.push(a.join(' '));
    try { assert.equal(reason.redactModuleReason('no page was fetched to read', 'seo'), 'no page was fetched to read'); } finally { console.warn = orig; }
    assert.deepEqual(logged, []);
  });

  it('every producer of a not-checked reason redacts: coverage, free check names, the stream event', () => {
    const results = browserModules.map((module) => ({ module, checks: [nc(RAW_BROWSER)], duration: 5 }));
    const cov = health.deriveModuleCoverage(results);
    assert.equal(cov.notChecked.length, browserModules.length);
    for (const n of cov.notChecked) assert.doesNotMatch(n.reason, FORBIDDEN);
    const names = health.deriveFreeCheckNames(results, browserModules);
    for (const n of names) assert.doesNotMatch(n.reason, FORBIDDEN);
    for (const r of results) assert.doesNotMatch(events.buildModuleEndEvent(r).reason, FORBIDDEN);
  });
});

describe('NOT CHECKED rendering: once, plain, no letter (defects 1a, 1c, 3)', () => {
  const entries = browserModules.map((module) => ({ module, reason: RAW_BROWSER }));

  it('the sentence appears ONCE with every module under it, marked NOT CHECKED', () => {
    const html = render(React.createElement(coverage.NotCheckedList, { entries, total: 20 }));
    assert.match(html, /NOT CHECKED: 8 of 20 checks did not run/);
    assert.equal(html.split(reason.BROWSER_NOT_RUN).length - 1, 1, 'the sentence is said once, not once per module');
    for (const m of browserModules) assert.ok(html.includes(m), m);
    assert.doesNotMatch(html, FORBIDDEN);
  });

  it('even a restored result carrying the OLD raw text renders without a path, tool name or command', () => {
    const html = render(React.createElement(coverage.NotCheckedList, { entries: [{ module: 'runtimeErrors', reason: RAW_BROWSER }] }));
    assert.doesNotMatch(html, FORBIDDEN);
  });

  it('under the website grade, a missing browser says the grade is not a full check', () => {
    const grade = { categories: { tls: { checked: true }, perf: { checked: true }, headers: { checked: true }, a11y: { checked: true } } };
    const html = render(React.createElement(coverage.GradeCoverage, { notCheckedReasons: entries, siteGrade: grade, totalModules: 20 }));
    assert.match(html, /browser checks .* were not run, so it is not a full check/);
    assert.doesNotMatch(html, FORBIDDEN);
  });

  it('CONTROL: nothing missing renders nothing (no false alarm on a complete scan)', () => {
    const grade = { categories: { tls: { checked: true } } };
    assert.equal(render(React.createElement(coverage.GradeCoverage, { notCheckedReasons: [], siteGrade: grade })), '');
  });
});

describe('one grade (defect 3)', () => {
  const grade = (tls, perf) => ({ categories: { tls: { checked: tls }, perf: { checked: perf }, headers: { checked: true }, a11y: { checked: true } } });
  const mods = [{ module: 'tlsSecurity', reason: 'x' }, { module: 'performance', reason: RAW_HOSTED }, { module: 'runtimeErrors', reason: RAW_BROWSER }];

  it('a module whose category the grade measured by its own probe is not listed as not checked beside it', () => {
    const out = gradeCov.notCheckedBesideGrade(mods, grade(true, true));
    assert.deepEqual(out.map((e) => e.module), ['runtimeErrors']);
  });

  it('CONTROL: when the grade did NOT measure that category, the module stays NOT CHECKED', () => {
    const out = gradeCov.notCheckedBesideGrade(mods, grade(false, false));
    assert.deepEqual(out.map((e) => e.module), ['tlsSecurity', 'performance', 'runtimeErrors']);
    for (const e of out) assert.doesNotMatch(e.reason, FORBIDDEN);
  });

  it('the page draws the website grade and the Health Score card is only the fallback', () => {
    const src = fs.readFileSync(path.join(APP, 'components', 'UrlScanFlow.tsx'), 'utf8');
    const grade = src.indexOf('{result.siteGrade ? (');
    const fallback = src.indexOf('<HealthScoreCard');
    assert.ok(grade > -1 && fallback > grade, 'siteGrade branch comes first');
    assert.match(src.slice(grade, fallback), /<GradeCoverage/);
    assert.doesNotMatch(src.slice(grade, fallback), /<HealthScoreCard/);
  });
});

describe('the finding carries its own title (defect 6)', () => {
  it('an accessibility, SEO and performance finding is titled by its message, not a generic label', () => {
    for (const [name, generic] of [['accessibility:img-alt', 'Accessibility issue'], ['seo:title-missing', 'SEO issue'], ['performance:slow', 'Performance issue']]) {
      const f = translateFinding({ name, severity: 'warning', message: `Image is missing alt text on 4 pages — add alt` });
      assert.equal(f.title, 'Image is missing alt text on 4 pages');
      assert.notEqual(f.title, generic);
    }
  });
  it('CONTROL: a message with nothing usable keeps the generic label', () => {
    assert.equal(ownTitle({ message: 'x' }, 'SEO issue'), 'SEO issue');
    assert.equal(ownTitle({}, 'SEO issue'), 'SEO issue');
  });
});

describe('only website modules show on a website scan (defect 5)', () => {
  it('memory is dropped; real modules stay', () => {
    assert.equal(modules.isApplicableToUrlScan('memory'), false);
    assert.equal(modules.isApplicableToUrlScan('webHeaders'), true);
    assert.deepEqual(modules.applicableResults([{ module: 'memory' }, { module: 'seo' }, { name: 'memory' }]).map((r) => r.module), ['seo']);
  });
  it('both web routes apply it to events and results', () => {
    for (const f of ['route.ts', 'stream/route.ts']) {
      const src = fs.readFileSync(path.join(APP, 'api', 'web', 'scan', f), 'utf8');
      assert.match(src, /applicableResults/, f);
    }
    const stream = fs.readFileSync(path.join(APP, 'api', 'web', 'scan', 'stream', 'route.ts'), 'utf8');
    assert.match(stream, /isApplicableToUrlScan/);
  });
});

describe('while paid scans are paused the preview does not dead-end (defect 6)', () => {
  const html = render(React.createElement(paused.FreePreviewEnds, { remaining: 16, targetUrl: 'https://example.com' }, React.createElement('p', null, 'Paid scans are paused.')));
  it('says the count, the paused line, and gives the exact free command', () => {
    assert.match(html, /16 more issues not shown in the free preview/);
    assert.match(html, /Paid scans are paused\./);
    assert.ok(html.includes('npx -p @gatetest/cli gatetest --crawl https://example.com --suite web'));
  });
  it('offers nothing to buy', () => {
    assert.doesNotMatch(html, /Unlock|\$\d|checkout|See pricing/);
  });
  it('the closing line uses the generated suite size, not "90+"', () => {
    const src = fs.readFileSync(path.join(APP, 'components', 'UrlScanFlow.tsx'), 'utf8');
    assert.doesNotMatch(src, /90\+ live checks/);
    assert.match(src, /siteStats\.suites\.web/);
  });
});

describe('the landing buttons reach the scan input (defect 7)', () => {
  it('they link to the real input id, which exists in UrlScanFlow; "#top" is gone', () => {
    const flow = fs.readFileSync(path.join(APP, 'components', 'UrlScanFlow.tsx'), 'utf8');
    assert.ok(flow.includes(`id="${focus.SCAN_INPUT_ID}"`), 'the id the button targets exists');
    const html = render(React.createElement(focus.FocusScanLink, { className: 'b' }, 'Scan my site'));
    assert.match(html, /href="#url-scan-input"/);
    for (const page of ['web', 'wp']) {
      const src = fs.readFileSync(path.join(APP, page, 'page.tsx'), 'utf8');
      assert.doesNotMatch(src, /href="#top"/, page);
      assert.match(src, /<FocusScanLink/, page);
    }
  });
});

describe('a missing browser is found by the doctor and the status note (defect 1b)', () => {
  const readiness = require(path.join(ROOT, 'src', 'core', 'browser-readiness.js'));
  const pw = { name: 'playwright', chromium: { executablePath: () => '/c/ms-playwright/chromium-1223/chrome-linux64/chrome' } };

  it('missing is reported with the one install command, ok when the revision directory is complete, not_checked without Playwright', () => {
    const missing = readiness.readBrowserReadiness({ playwright: pw, shellDir: '/c/ms-playwright/chromium_headless_shell-1223', exists: () => false });
    assert.equal(missing.state, 'missing');
    const ok = readiness.readBrowserReadiness({ playwright: pw, shellDir: '/c/ms-playwright/chromium_headless_shell-1223', exists: (p) => p.endsWith('INSTALLATION_COMPLETE') });
    assert.equal(ok.state, 'ok');
    assert.equal(readiness.readBrowserReadiness({ playwright: null }).state, 'not_checked');
    assert.deepEqual(readiness.readBrowserBlock({ playwright: pw, shellDir: '/x', exists: () => false }), { state: 'missing' }, 'no path leaves the box');
  });

  it('platform-health carries browser_missing as a NOTE (the site is up), and only when missing', () => {
    const { computePlatformHealth } = require(path.join(LIB, 'platform-health.js'));
    const base = { verdict: { checks: { db: { status: 'ok' }, queue: { status: 'ok' }, ai: { status: 'ok' } } }, backups: { status: 'ok' } };
    assert.deepEqual(computePlatformHealth({ ...base, browser: { state: 'missing' } }).healthNotes, ['browser_missing']);
    assert.deepEqual(computePlatformHealth({ ...base, browser: { state: 'ok' } }).healthNotes, []);
  });

  it('the doctor has the check, and the deploy has the idempotent step', async () => {
    const { runDoctor } = require(path.join(ROOT, 'src', 'core', 'doctor.js'));
    const r = await runDoctor({ projectRoot: ROOT, probeAnthropic: false });
    assert.ok(r.lines.some((l) => /headless browser/.test(l.line)), 'a doctor line about the browser');
    const sh = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', 'deploy-on-box.sh'), 'utf8');
    assert.match(sh, /step browser\nif ! bash scripts\/ops\/ensure-browser\.sh install/);
    const ens = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'ensure-browser.sh'), 'utf8');
    assert.match(ens, /already installed/, 'idempotent: nothing is downloaded when the revision is present');
    assert.match(ens, /--only-shell/);
  });
});
