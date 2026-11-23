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
let React, render, cards, paused, focus;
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
  cards = require(path.join(APP, 'components', 'url-scan-flow-cards.tsx'));
  paused = require(path.join(APP, 'components', 'url-scan-flow-paused.tsx'));
  focus = require(path.join(APP, 'components', 'FocusScanLink.tsx'));
});
after(() => {
  for (const ext of ['.ts', '.tsx']) {
    if (saved[ext]) Module._extensions[ext] = saved[ext];
    else delete Module._extensions[ext];
  }
});

const health = require(path.join(LIB, 'health-score.js'));
const events = require(path.join(LIB, 'scan-stream-events.js'));
const gradeCov = require(path.join(LIB, 'site-grade-coverage.js'));
const { ownTitle, translateFinding } = require(path.join(LIB, 'scan-finding-translate.js'));

const nc = (message) => ({ name: 'x:not-checked', passed: true, notChecked: true, message });
const browserModules = ['runtimeErrors', 'consoleErrors', 'formTesting', 'interactiveElements', 'mobileRendering', 'performanceBudget', 'visualRegression', 'designSystemCompliance'];

// The reviewer's 30 fuzz strings (rv-webscan/fuzz.js, 2026-11-22), verbatim.
const FUZZ = [
"ENOENT: no such file or directory, open '/var/lib/gatetest/x.json'",
"spawn /opt/gatetest/node_modules/.bin/chrome ENOENT",
"getaddrinfo ENOTFOUND db.internal.gatetest.local",
"getaddrinfo ENOTFOUND example-nonexistent.com",
"connect ECONNREFUSED 10.0.1.1:3000",
"connect ECONNREFUSED 127.0.0.1:5432",
"unable to verify the first certificate",
"self signed certificate in certificate chain",
"Timed out after 30000ms waiting for page",
"Navigation timeout of 30000 ms exceeded",
"Your site returned 403 to our scanner",
"Site returned HTTP 403 for https://example.com/var/lib/page",
"Error: Cannot find module 'foo'\n    at Function.Module._resolveFilename (node:internal/modules/cjs/loader:1039:15)",
"Authorization: Bearer sk_live_abcdefghijklmnop1234567890",
"token ghp_abcdefghijklmnopqrstuvwxyz0123456789 rejected",
"DATABASE_URL is not set",
"ANTHROPIC_API_KEY missing",
"postgres://user:pass@db.tallrig.internal:5432/gt refused",
"gatetest-1 box ssh failed",
"fetch failed: connect ETIMEDOUT 169.254.169.254:80",
"Error: EACCES: permission denied, mkdir '/home/gatetest/.cache'",
"C:\\Users\\bob\\x failed",
"DNS lookup failed for www.example.com",
"The page https://example.com/var/lib/foo returned 404",
"socket hang up",
"Protocol error (Page.navigate): Target closed",
"read ECONNRESET",
"Request failed with status code 500 at https://api.tallrig.com/v1/x",
"unexpected token < in JSON at position 0",
"Failed to launch: GT_RUNTIME_URL=http://10.77.0.5 unreachable",
"SESSION_SECRET not configured",
"module requires Lighthouse CLI installed (lighthouse)",
"Cannot read properties of undefined (reading 'x')",
];

const { customerReason } = require(path.join(LIB, 'not-checked-copy.js'));

describe('a reason shown to a customer comes from the one allowlist (not-checked-copy.js customerReason)', () => {
  it('POSITIVE CONTROL: the production string really contains a path, the tool name and the command', () => {
    assert.match(RAW_BROWSER, /\/var\/lib\/gatetest/);
    assert.match(RAW_BROWSER, /playwright/i);
    assert.match(RAW_BROWSER, /npx/);
  });

  it('every one of the 30 fuzz strings yields a sentence carrying none of its path, host, address or secret tokens', () => {
    assert.ok(FUZZ.length >= 30);
    for (const c of FUZZ) {
      const out = customerReason(c);
      for (const tok of c.split(/[\s,'"()<>:=;]+/).filter((t) => /[/@.]|_|\d{2,}|[A-Z]{4,}/.test(t) && t.length > 3 && t !== 'HTTP')) {
        assert.ok(!out.includes(tok), `${JSON.stringify(tok)} leaked into ${out}`);
      }
    }
  });

  it('the browser case and the hosted-tool case become plain phrases without the tool, path or command', () => {
    assert.doesNotMatch(customerReason(RAW_BROWSER, 'runtimeErrors'), FORBIDDEN);
    assert.match(customerReason(RAW_BROWSER, 'runtimeErrors'), /browser/);
    assert.doesNotMatch(customerReason(RAW_HOSTED, 'performance'), FORBIDDEN);
  });

  it('every producer of a not-checked reason maps it: coverage, free check names, the stream event', () => {
    const results = browserModules.map((module) => ({ module, checks: [nc(RAW_BROWSER)], duration: 5 }));
    const cov = health.deriveModuleCoverage(results);
    assert.equal(cov.notChecked.length, browserModules.length);
    for (const n of cov.notChecked) assert.doesNotMatch(n.reason, FORBIDDEN);
    for (const n of health.deriveFreeCheckNames(results, browserModules)) assert.doesNotMatch(n.reason, FORBIDDEN);
    for (const r of results) assert.doesNotMatch(events.buildModuleEndEvent(r).reason, FORBIDDEN);
  });

  it('a module whose subject the grade measures itself is flagged for the ticker, not shown as "not checked"', () => {
    const r = { module: 'tlsSecurity', checks: [nc('this module reads source code for TLS bypass')], duration: 1 };
    assert.equal(events.buildModuleEndEvent(r, { coveredByGrade: ['tlsSecurity', 'performance'] }).coveredByGrade, true);
    assert.equal(events.buildModuleEndEvent(r).coveredByGrade, undefined, 'CONTROL: without the option nothing changes');
  });
});

describe('under the website grade: one coverage statement (defects 1c, 3)', () => {
  const entries = browserModules.map((module) => ({ module, reason: RAW_BROWSER }));
  const grade4 = { categories: { tls: { checked: true }, perf: { checked: true }, headers: { checked: true }, a11y: { checked: true } } };

  it('a missing browser is detected from the mapped entries, and the grade is said not to be a full check', () => {
    const beside = gradeCov.notCheckedBesideGrade(entries, grade4);
    assert.equal(beside.length, browserModules.length);
    assert.equal(gradeCov.browserChecksMissing(beside), true);
    const src = fs.readFileSync(path.join(APP, 'components', 'UrlScanFlow.tsx'), 'utf8');
    assert.match(src, /browser checks \(JavaScript errors, page rendering, interaction\) were not run, so it is not a full check/);
  });

  it('CONTROL: nothing missing is no browser alarm, and an unrelated reason is not a missing browser', () => {
    assert.equal(gradeCov.browserChecksMissing([]), false);
    assert.equal(gradeCov.browserChecksMissing([{ module: 'links', reason: 'no live page was fetched for this scan' }]), false);
  });

  it('the rendered list (main\'s NotCheckedLines) says it once per class, with no path or tool name', () => {
    const html = render(React.createElement(cards.NotCheckedLines, { notCheckedModules: browserModules, notCheckedReasons: entries, totalModules: 20 }));
    assert.match(html, /8 of 20 checks did not run on this scan/);
    assert.equal(html.split('browser checks did not run on this scan').length - 1, 1, 'said once for the class, not once per module');
    assert.doesNotMatch(html, FORBIDDEN);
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
    assert.match(src.slice(grade, fallback), /<NotCheckedLines/);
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

describe('only website modules are in the website suites (defect 5, counts agree)', () => {
  const { DEFAULT_CONFIG } = require(path.join(ROOT, 'src', 'core', 'config.js'));
  const stats = require(path.join(APP, 'data', 'site-stats.json'));
  it('memory is a repository module (it reads .gatetest/ in a project root) and is not in suites.web or suites.wp', () => {
    assert.ok(!DEFAULT_CONFIG.suites.web.includes('memory'));
    assert.ok(!DEFAULT_CONFIG.suites.wp.includes('memory'));
    assert.ok(DEFAULT_CONFIG.suites.quick.includes('memory') || DEFAULT_CONFIG.suites.full.includes('memory'), 'CONTROL: it still runs where a project exists');
  });
  it('the generated counts equal the suites, so "N-module live-site suite" equals the modules a scan reports', () => {
    assert.equal(stats.suites.web, DEFAULT_CONFIG.suites.web.length);
    assert.equal(stats.suites.wp, DEFAULT_CONFIG.suites.wp.length);
  });
  it('no scan-route shim hides modules any more (the suite is the one list)', () => {
    for (const f of ['route.ts', 'stream/route.ts']) {
      assert.doesNotMatch(fs.readFileSync(path.join(APP, 'api', 'web', 'scan', f), 'utf8'), /applicableResults|isApplicableToUrlScan/, f);
    }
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
