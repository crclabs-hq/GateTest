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

// Every sentence the redactor may ever produce, as anchored patterns (the closed set).
const CLOSED_SET = [
  /^not checked$/,
  /^These checks need a browser and were not run on this scan\.$/,
  /^This check reads a project's source code and does not apply to a website scan\.$/,
  /^This check needs a tool that hosted scans do not run\. It runs with the free command-line scan\.$/,
  /^The scan ran out of time( \(\d{1,4} s\))? before this check ran\.$/,
  /^The site's address could not be found, so this check could not read it\.$/,
  /^A secure connection to the site could not be established, so this check could not read it\.$/,
  /^The site did not answer (within \d{1,4} s|in time), so this check could not finish\.$/,
  /^The site refused the request \(HTTP [45]\d\d\); it may be blocking scanners\.$/,
  /^The site refused or dropped the connection, so this check could not read it\.$/,
  /^A request during this check failed with HTTP [45]\d\d\.$/,
  /^The page could not be fetched, so this check had nothing to read\.$/,
  /^This check could not run on this scan\.$/,
  /^This address answers with data, not a web page, so this check does not apply\.$/,
  /^This page is built in the browser, so there was no server-rendered content for this check to audit\.$/,
  /^This does not look like a WordPress site, so the WordPress-specific checks were not run\.$/,
  /^No plugin files were visible on this site, so there was nothing to check\.$/,
  /^The site does not reveal its PHP version, so no support verdict is given\.$/,
  /^No theme was detected on this site, so there was nothing to check\.$/,
];
const inClosedSet = (t) => CLOSED_SET.some((re) => re.test(t));

describe('a reason shown to a customer is one of a closed set of sentences (defect 1a, allow-list)', () => {
  it('POSITIVE CONTROL: the production string really contains a path, the tool name and the command', () => {
    assert.match(RAW_BROWSER, /\/var\/lib\/gatetest/);
    assert.match(RAW_BROWSER, /playwright/i);
    assert.match(RAW_BROWSER, /npx/);
  });

  it('every one of the 30 fuzz strings yields a closed-set sentence carrying none of its tokens', () => {
    assert.ok(FUZZ.length >= 30);
    for (const c of FUZZ) {
      const out = reason.customerSafeReason(c);
      assert.ok(inClosedSet(out), `${JSON.stringify(c)} => ${out}`);
      // No token of the input (a path, host, address, scheme, env name, secret) appears in the output.
      for (const tok of c.split(/[\s,'"()<>:=;]+/).filter((t) => /[/@.]|_|\d{2,}|[A-Z]{4,}/.test(t) && t.length > 3 && t !== 'HTTP')) {
        assert.ok(!out.includes(tok), `${JSON.stringify(tok)} leaked into ${out}`);
      }
    }
  });

  it('CONTROL: what the customer needs stays specific (their site refused, DNS, TLS, timeout)', () => {
    assert.match(reason.customerSafeReason('Your site returned 403 to our scanner'), /refused the request \(HTTP 403\)/);
    assert.match(reason.customerSafeReason('Site returned HTTP 403 for https://example.com/var/lib/page'), /HTTP 403/, 'a /var/ path in the CUSTOMER URL is not over-redacted');
    assert.match(reason.customerSafeReason('getaddrinfo ENOTFOUND example-nonexistent.com'), /address could not be found/);
    assert.match(reason.customerSafeReason('unable to verify the first certificate'), /secure connection .* could not be established/);
    assert.match(reason.customerSafeReason('Navigation timeout of 30000 ms exceeded'), /within 30 s/);
    assert.match(reason.customerSafeReason('budget exhausted after 50 s'), /out of time \(50 s\)/);
    assert.doesNotMatch(reason.customerSafeReason('This page uses a chrome-less browser layout'), /need a browser/, 'the word "browser" alone is not a missing browser');
  });

  it('redaction is idempotent: a sentence that is already redacted passes through unchanged (the card redacts again on display)', () => {
    for (const c of FUZZ.concat([RAW_BROWSER, RAW_HOSTED])) {
      const once = reason.customerSafeReason(c);
      assert.equal(reason.customerSafeReason(once), once, once);
    }
    assert.equal(reason.customerSafeReason('The site refused the request (HTTP 404); it may be blocking scanners.'), 'The site refused the request (HTTP 404); it may be blocking scanners.');
    assert.equal(reason.customerSafeReason('Totally new free text from somewhere'), reason.GENERIC, 'CONTROL: free text is never passed through');
  });

  it('OUR side is never blamed on the customer: an internal host, address or credential URL is generic, not "the site refused"', () => {
    for (const c of ['connect ECONNREFUSED 10.0.1.1:3000', 'getaddrinfo ENOTFOUND db.internal.gatetest.local', 'postgres://user:pass@db.tallrig.internal:5432/gt refused']) {
      assert.equal(reason.customerSafeReason(c), reason.GENERIC, c);
    }
  });

  it('the browser case becomes one plain sentence; the hosted wording is about a tool, not "the scanned repository"', () => {
    assert.equal(reason.customerSafeReason(RAW_BROWSER), reason.BROWSER_NOT_RUN);
    const out = reason.customerSafeReason(RAW_HOSTED);
    assert.doesNotMatch(out, /repository|source files/);
    assert.match(out, /hosted scans do not run/);
  });

  it('the log gets one closed record (code, module, reduced message), never a copy of the raw text', () => {
    const logged = [];
    const orig = console.warn; console.warn = (...a) => logged.push(a.join(' '));
    try { reason.redactModuleReason(RAW_BROWSER, 'runtimeErrors'); } finally { console.warn = orig; }
    assert.equal(logged.length, 1);
    assert.match(logged[0], /module=runtimeErrors code=browser_missing/);
    assert.doesNotMatch(logged[0], /ms-playwright|gatetest\/\.cache|\/var\//, 'the log line is a closed record, not a filtered copy');
  });

  it('every producer of a not-checked reason redacts: coverage, free check names, the stream event', () => {
    const results = browserModules.map((module) => ({ module, checks: [nc(RAW_BROWSER)], duration: 5 }));
    const cov = health.deriveModuleCoverage(results);
    assert.equal(cov.notChecked.length, browserModules.length);
    for (const n of cov.notChecked) assert.ok(inClosedSet(n.reason), n.reason);
    for (const n of health.deriveFreeCheckNames(results, browserModules)) assert.ok(inClosedSet(n.reason), n.reason);
    for (const r of results) assert.ok(inClosedSet(events.buildModuleEndEvent(r).reason));
  });

  it('a module whose subject the grade measures itself is flagged for the ticker, not shown as "not checked"', () => {
    const r = { module: 'tlsSecurity', checks: [nc('this module reads source code for TLS bypass')], duration: 1 };
    assert.equal(events.buildModuleEndEvent(r, { coveredByGrade: ['tlsSecurity', 'performance'] }).coveredByGrade, true);
    assert.equal(events.buildModuleEndEvent(r).coveredByGrade, undefined, 'CONTROL: without the option nothing changes');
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
