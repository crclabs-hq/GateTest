'use strict';

// A website scan result never shows a visitor a raw server reason (2026-11-22, measured on
// production: a Playwright banner with the box's cache path, "npx playwright install",
// "npm install playwright" on a website scan). One definition (lib/not-checked-copy.js) maps a
// raw reason to a customer sentence by class; a category that did not run shows "Not checked",
// never a grade. The fixture is the production capture, verbatim.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const wsite = path.join(__dirname, '../website');
const ts = require(path.join(wsite, 'node_modules/typescript'));
const React = require(path.join(wsite, 'node_modules/react'));
const { renderToString } = require(path.join(wsite, 'node_modules/react-dom/server'));
const copy = require('../website/app/lib/not-checked-copy');
const { gradeScan, CATEGORIES } = require('../website/app/lib/site-grade');
const captured = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/web-not-checked-reasons.json'), 'utf8')).notChecked;

const FORBIDDEN = [/\/var\/lib|\.cache|ms-playwright|chrome-headless-shell/i, /\bnpx\b/i, /Playwright Team/i, /npm install/i, /playwright/i, /[╔-╬]/, /browserType/i, /<3/];

function load(file, stubs = {}) {
  const origLoad = Module._load;
  const origTsx = Module._extensions['.tsx'];
  const origTs = Module._extensions['.ts'];
  const compile = (m, f) => m._compile(ts.transpileModule(fs.readFileSync(f, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText, f);
  Module._extensions['.tsx'] = compile;
  Module._extensions['.ts'] = compile;
  Module._load = function (req, parent, isMain) {
    for (const [re, v] of Object.entries(stubs)) if (new RegExp(re).test(req)) return v;
    if (req.startsWith('@/')) return origLoad.call(this, path.join(wsite, req.slice(2)), parent, isMain);
    if (req === 'react' || req.startsWith('react/')) return origLoad.call(this, path.join(wsite, 'node_modules', req), parent, isMain);
    return origLoad.apply(this, arguments);
  };
  try { return require(file); }
  finally { Module._load = origLoad; Module._extensions['.tsx'] = origTsx; if (origTs) Module._extensions['.ts'] = origTs; }
}
const stubFn = () => () => null;
const cards = load('../website/app/components/url-scan-flow-cards.tsx', { 'FindingWrong$': { FindingWrong: stubFn() }, 'SalesGate$': { SalesGate: stubFn(), SalesClosedNote: stubFn() } });
const { SiteGradeCard } = load('../website/app/components/SiteGradeCard.tsx');
const text = (el) => renderToString(el).replace(/<!-- -->/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('the capture holds the twelve raw reasons, and the raw text really carries the internals (positive control)', () => {
  assert.equal(captured.length, 12);
  const all = captured.map((c) => c.reason).join(' ');
  for (const re of [/\/var\/lib/, /npx playwright install/, /Playwright Team/, /npm install playwright/]) assert.match(all, re);
});

test('no raw reason, whatever its class, comes back with a path, npx, npm install or a tool banner', () => {
  for (const c of captured) {
    for (const out of [copy.describeNotChecked(c.reason, c.module), copy.customerReason(c.reason, c.module)]) {
      for (const re of FORBIDDEN) assert.doesNotMatch(out, re, `${c.module}: ${out}`);
    }
  }
  for (const l of copy.summarizeNotChecked(captured)) for (const re of FORBIDDEN) assert.doesNotMatch(l.text, re);
});

test('the twelve captured reasons group by class, repeats once: "10 browser checks did not run on this scan"', () => {
  const lines = copy.summarizeNotChecked(captured);
  assert.equal(lines.reduce((n, l) => n + l.count, 0), 12);
  assert.equal(lines[0].text, '10 browser checks did not run on this scan');
  assert.ok(lines.some((l) => l.key === 'repository' && l.count === 1), 'tlsSecurity reads source code: needs a repository');
  assert.ok(lines.some((l) => l.key === 'unavailable' && l.count === 1), 'Lighthouse is not available on a hosted scan');
});

test('classes: deployed site, account scan, timeout; a clean customer sentence passes through (controls)', () => {
  assert.equal(copy.classifyNotChecked('this check needs a deployed site'), 'deployed-site');
  assert.equal(copy.classifyNotChecked('needs an account installation'), 'account');
  assert.equal(copy.classifyNotChecked('timed out after 30s'), 'timeout');
  assert.equal(copy.customerReason('the page answered HTTP 403 (blocked or an error page), so it does not describe the site'), 'the page answered HTTP 403 (blocked or an error page), so it does not describe the site');
  assert.equal(copy.summarizeNotChecked([{ module: 'a', reason: 'x' }])[0].text, '1 check is not available on this scan');
});

test('the scan card prints the grouped sentence and none of the raw text', () => {
  const t = text(React.createElement(cards.HealthScoreCard, {
    score: 46, grade: 'D', summary: 's', totalModules: 20,
    notCheckedModules: captured.map((c) => c.module), notCheckedReasons: captured,
  }));
  assert.match(t, /12 of 20 checks did not run on this scan/);
  assert.match(t, /10 browser checks did not run on this scan/);
  for (const re of FORBIDDEN) assert.doesNotMatch(t, re);
});

test('the per-module list prints the class phrase, not the raw reason', () => {
  const t = text(React.createElement(cards.ModuleChecksCard, { moduleChecks: [{ module: 'consoleErrors', status: 'not-checked', reason: captured[9].reason, checks: [] }] }));
  assert.match(t, /not checked — browser checks did not run on this scan/);
  for (const re of FORBIDDEN) assert.doesNotMatch(t, re);
});

// ── a category that did not run is "Not checked", amber, never a grade ──────
const livePage = { status: 200, headers: { 'content-type': 'text/html' }, html: '<html lang="en"><body><main></main></body></html>', timing: { ttfbMs: 40, totalMs: 80 } };
const tls = { status: 'ok', authorized: true, protocol: 'TLSv1.3', daysToExpiry: 200 };
const mod = (name, summary, extra = {}) => ({ module: name, status: 'passed', checks: [{ name: summary, passed: true, message: 'Live accessibility check: ok' }], ...extra });

test('accessibility module did not run: its category is Not checked with no grade letter, N of N counts only the ones that ran', () => {
  const results = [
    mod('webHeaders', 'web-headers:live-summary'),
    mod('cookieSecurity', 'cookie-sec:live-summary'),
    { module: 'accessibility', status: 'skipped', error: captured[2].reason, checks: [{ name: 'a11y:x', passed: false, notChecked: true, message: captured[2].reason }] },
  ];
  const grade = gradeScan({ results, livePage, tls, targetUrl: 'https://example.com/' });
  assert.equal(grade.categories.a11y.checked, false);
  assert.equal(grade.categories.a11y.grade, null);
  assert.equal(grade.checkedCount, CATEGORIES.length - 1);
  const html = renderToString(React.createElement(SiteGradeCard, { siteGrade: grade, targetUrl: 'https://example.com/', scannedAt: '2026-11-22T00:00:00Z', getShareUrl: () => 'x' }));
  const t = text(React.createElement(SiteGradeCard, { siteGrade: grade, targetUrl: 'https://example.com/', scannedAt: '2026-11-22T00:00:00Z', getShareUrl: () => 'x' }));
  assert.match(t, new RegExp(`${CATEGORIES.length - 1} of ${CATEGORIES.length} categories checked`));
  assert.match(t, /Accessibility Not checked/);
  assert.doesNotMatch(html, /Accessibility grade [A-F]/);
  assert.match(html, /bg-amber-500\/10 text-amber-300/);
  for (const re of FORBIDDEN) assert.doesNotMatch(t, re);
});

test('control: every category ran, each shows its grade and nothing is "Not checked"', () => {
  const results = [
    mod('webHeaders', 'web-headers:live-summary'),
    mod('cookieSecurity', 'cookie-sec:live-summary'),
    mod('accessibility', 'a11y:live-summary'),
  ];
  const grade = gradeScan({ results, livePage, tls, targetUrl: 'https://example.com/' });
  const t = text(React.createElement(SiteGradeCard, { siteGrade: grade, targetUrl: 'https://example.com/', scannedAt: '2026-11-22T00:00:00Z', getShareUrl: () => 'x' }));
  assert.match(t, new RegExp(`${CATEGORIES.length} of ${CATEGORIES.length} categories checked`));
  assert.doesNotMatch(t, /Not checked/);
});

// ── the allowlist: a closed set, not a denylist of internals ────────────────
const LEAKS = [
  'connect to 10.0.0.5:5432 refused',
  'DATABASE_URL=postgres://u:p@db.internal/x is not set',
  'GATETEST_KEY=sk_live_abc123 missing',
  'https://user:pass@host.example/path returned 500',
  'password=hunter2',
  'relation "users" does not exist',
  'SELECT * FROM users WHERE id = 1',
  'read ENOENT ~/.config/foo',
  'could not open C:/Users/bob/x',
  'failed at line 42 in src/modules/foo.js',
  '169.254.169.254 unreachable',
  'localhost:3000 refused',
  'the page answered HTTP 403 (blocked or an error page), so it does not describe the site; token=abc',
  'the TLS handshake did not complete (ECONNRESET) at 10.1.2.3',
  'the security headers check failed to run (connect ECONNREFUSED 127.0.0.1:5432)',
  'the page answered HTTP 4O3 (blocked or an error page), so it does not describe the site',
];
test('every leaking string maps to a fixed class phrase, never to itself or any part of itself', () => {
  const phrases = new Set(['browser checks did not run on this scan', 'needs a deployed site', 'needs a repository, so it is not part of a website scan', 'needs an account scan', 'timed out before finishing', 'could not complete on this scan', 'not available on this scan']);
  for (const raw of LEAKS) {
    for (const out of [copy.customerReason(raw), copy.customerReason(raw, undefined, 'failed'), copy.describeNotChecked(raw)]) {
      assert.ok(phrases.has(out), `${raw} -> ${out}`);
    }
    assert.equal(copy.allowedSentence(raw), null, raw);
  }
});
test('authored sentences pass, rebuilt from digit slots only (control pair)', () => {
  assert.equal(copy.customerReason('the page answered HTTP 403 (blocked or an error page), so it does not describe the site'), 'the page answered HTTP 403 (blocked or an error page), so it does not describe the site');
  assert.equal(copy.customerReason('no TLS handshake within 8 s'), 'no TLS handshake within 8 s');
  assert.equal(copy.customerReason('the TLS handshake did not complete (ECONNRESET)'), 'the TLS handshake did not complete');
  assert.equal(copy.customerReason('the accessibility check did not finish'), 'the accessibility check did not finish');
  assert.equal(copy.customerReason('No package.json at repo root'), 'No package.json at repo root');
  assert.equal(copy.customerReason('the page could not be fetched'), 'the page could not be fetched');
});
test('a section that failed with an unknown reason says "could not complete", not "not available"', () => {
  assert.equal(copy.customerReason('relation "users" does not exist', undefined, 'failed'), 'could not complete on this scan');
});

// ── the other render sites ──────────────────────────────────────────────────
test('paid report CheckTable: a skipped row prints the customer sentence, not the raw reason', () => {
  const { CheckTable } = load('../website/app/components/report/CheckTable.tsx', { '\\.css$': {} });
  const rows = [
    { name: 'a', status: 'skipped', checks: 0, issues: 0, duration: 0, skipped: 'DATABASE_URL=postgres://u:p@db.internal/x is not set' },
    { name: 'b', status: 'skipped', checks: 0, issues: 0, duration: 0, skipped: 'no package.json at repo root' },
  ];
  const t = text(React.createElement(CheckTable, { rows }));
  assert.doesNotMatch(t, /postgres|DATABASE_URL|db\.internal/);
  assert.match(t, /not available on this scan/);
  assert.match(t, /no package\.json at repo root/);
});
test('fix-report PR comment: failed and not-checked reasons go through the same function', () => {
  const { renderFixReport } = require('../website/app/lib/fix-report-comment');
  const md = renderFixReport({
    verification: { state: 'failed', reason: 'ENOENT /var/lib/gatetest/x.js at line 9' },
    architecture: { state: 'not-checked', reason: 'GATETEST_KEY=sk_live_abc123 missing' },
  });
  assert.doesNotMatch(md, /ENOENT|\/var\/lib|sk_live|GATETEST_KEY/);
  assert.match(md, /could not complete on this scan/);
  assert.match(md, /not available on this scan/);
});
test('/wp reasons reach the page through the same component', () => {
  const t = text(React.createElement(cards.NotCheckedLines, {
    notCheckedModules: ['wpA', 'wpB'], totalModules: 5,
    notCheckedReasons: [{ module: 'wpA', reason: 'needs a deployed WordPress site, token=abc' }, { module: 'wpB', reason: 'ENOENT /srv/wp/x' }],
  }));
  assert.match(t, /2 of 5 checks did not run on this scan/);
  assert.doesNotMatch(t, /token=|ENOENT|\/srv/);
});
test('the web card words the summary without module names; the CLI line keeps them', () => {
  const engine = 'Health Score: 46/100 (D). 19 root-cause clusters. Score computed over 8 of 20 modules — 12 of 20 modules not checked: tlsSecurity, performance.';
  const out = copy.customerSummary(engine, 12, 20);
  assert.equal(out, 'Health Score: 46/100 (D). 19 root-cause clusters. Score computed over 8 of 20 checks.');
  assert.doesNotMatch(out, /tlsSecurity|modules/);
  const t = text(React.createElement(cards.HealthScoreCard, { score: 46, grade: 'D', summary: engine, totalModules: 20, notCheckedModules: captured.map((c) => c.module), notCheckedReasons: captured }));
  assert.doesNotMatch(t, /tlsSecurity|runtimeErrors|crossBrowser/);
  assert.match(engine, /tlsSecurity/);
});
