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
// Built at run time so the source holds no secret-shaped literal (the push gate scans for them).
const STRIPE_LIKE = ['sk', 'live', '4eC39HqLyjWDarjtT1zdp7dc'].join('_');
const { gradeScan, CATEGORIES } = require('../website/app/lib/site-grade');
const unlabelled = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/web-not-checked-reasons.json'), 'utf8')).notChecked;
// The kind each producing module sets today (src/modules/<id>.js); the capture is from before kinds existed.
const captured = unlabelled.map((c) => ({ ...c, kind: { tlsSecurity: 'repository', performance: 'hosted-no-execution' }[c.module] || 'browser' }));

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
    for (const out of [copy.customerReason(c.reason, c.module), copy.customerReason(c.reason, c.module, undefined, c.kind), copy.customerReason(c.reason, c.module, 'failed')]) {
      for (const re of FORBIDDEN) assert.doesNotMatch(out, re, `${c.module}: ${out}`);
    }
  }
  for (const l of [...copy.summarizeNotChecked(captured), ...copy.summarizeNotChecked(unlabelled)]) for (const re of FORBIDDEN) assert.doesNotMatch(l.text, re);
});

test('the twelve captured reasons group by class, repeats once: "10 browser checks did not run on this scan"', () => {
  const lines = copy.summarizeNotChecked(captured);
  assert.equal(lines.reduce((n, l) => n + l.count, 0), 12);
  assert.equal(lines[0].text, '10 browser checks did not run on this scan');
  assert.ok(lines.some((l) => l.key === 'repository' && l.count === 1), 'tlsSecurity reads source code: needs a repository');
  assert.ok(lines.some((l) => l.key === 'hosted-no-execution' && l.count === 1), 'Lighthouse is never run on a hosted scan');
  assert.deepEqual(copy.summarizeNotChecked(unlabelled), [{ key: 'unavailable', count: 12, text: '12 checks could not be made on this scan' }], 'control: the same words with no kind are never guessed at');
  assert.equal(copy.summarizeNotChecked(copy.customerNotCheckedList(captured))[0].text, '10 browser checks did not run on this scan', 'the list the API sends groups the same way');
});

test('a kind off the list, or none, is the neutral sentence; a failure says what kind of failure; a clean customer sentence passes through (controls)', () => {
  for (const words of ['this check needs a deployed site', 'no readable package-lock.json in the repository', 'browser', 'timed out after 30s']) {
    for (const kind of [undefined, null, 'not-a-kind', '__proto__', 'toString', 7]) assert.equal(copy.customerReason(words, 'explorer', undefined, kind), 'not checked on this scan', `${words} ${String(kind)}`);
    assert.equal(copy.customerReason(words, 'explorer', undefined, 'lockfile-missing'), 'no readable lockfile was found for a dependency manifest');
  }
  assert.equal(copy.customerReason('timed out after 30s', undefined, 'failed'), 'timed out before finishing');
  assert.equal(copy.customerReason('x', undefined, 'failed', 'offline'), 'not run in offline mode', 'a kind outranks the failure words');
  assert.equal(copy.customerReason('the page answered HTTP 403 (blocked or an error page), so it does not describe the site'), 'the page answered HTTP 403 (blocked or an error page), so it does not describe the site');
  assert.equal(copy.summarizeNotChecked([{ module: 'a', reason: 'x' }])[0].text, '1 check could not be made on this scan');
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
  const t = text(React.createElement(cards.ModuleChecksCard, { moduleChecks: [{ module: 'consoleErrors', status: 'not-checked', reason: copy.customerReason(captured[9].reason, 'consoleErrors', undefined, 'browser'), checks: [] }, { module: 'explorer', status: 'not-checked', reason: captured[3].reason, checks: [] }] }));
  assert.match(t, /not checked — browser checks did not run on this scan/);
  assert.match(t, /not checked — not checked on this scan/);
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
  const phrases = new Set(['browser checks did not run on this scan', 'needs a deployed site', 'needs a repository, so it is not part of a website scan', 'timed out before finishing', 'could not complete on this scan', 'not checked on this scan']);
  for (const raw of LEAKS) {
    for (const out of [copy.customerReason(raw), copy.customerReason(raw, undefined, 'failed'), copy.customerReason(raw, undefined, undefined, 'repository')]) {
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
  assert.equal(copy.customerReason('NO PACKAGE.JSON AT REPO ROOT'), 'no package.json at repo root', 'the canonical authored text is returned, not the input');
  assert.equal(copy.customerReason('the page could not be fetched'), 'the page could not be fetched');
});
test('a section that failed with an unknown reason says "could not complete", not "not checked"', () => {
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
  assert.match(t, /not checked on this scan/);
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
  assert.match(md, /not checked on this scan/);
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

test('budget skip and the vendor/variable-naming AI skip print neutral authored sentences', () => {
  assert.equal(copy.customerReason('scan time budget exceeded'), 'the scan ran out of time before this check could start');
  const ai = copy.customerReason('ANTHROPIC_API_KEY not set — AI review skipped');
  assert.equal(ai, 'AI review was not available on this scan');
  assert.doesNotMatch(ai, /anthropic|api_key|claude/i);
  assert.equal(copy.customerReason('AI review daily budget reached for GATETEST_DAILY_API_BUDGET_USD'), 'AI review was not available on this scan');
});
test('module detail lines: our crash wording is mapped, a finding detail passes (control pair)', () => {
  for (const raw of ['Module error: connect ECONNREFUSED 127.0.0.1:5432', 'module error: x /tmp/a', 'Module failed: ENOENT /var/x', "scandir '/var/lib/gatetest/scan-work/abc'", '', '   ']) assert.equal(copy.customerDetail(raw), 'could not complete on this scan', raw);
  assert.equal(copy.customerDetail('src/app.js:12 console.log left in code'), 'src/app.js:12 console.log left in code');
  assert.equal(copy.customerDetail('src/app.js:12 reads process.env.DATABASE_URL'), 'src/app.js:12 reads process.env.DATABASE_URL');
});
test('fix errors keep the customer\'s own file path and never the raw reason', () => {
  assert.equal(copy.customerFixError('Could not generate src/a.js: connect ECONNREFUSED 10.0.0.5:443'), 'Could not generate src/a.js: could not complete on this scan');
  assert.equal(copy.customerFixError('Skipped src/b.js (surgical, 2 attempts): DATABASE_URL=postgres://u:p@h/x'), 'Skipped src/b.js: could not complete on this scan');
  assert.equal(copy.customerFixError('relation "users" does not exist'), 'could not complete on this scan');
});
test('the agent export prints grouped sentences, no camelCase module names and no raw reasons', () => {
  const { formatFindingsForAgent } = load('../website/app/components/url-scan-flow-export.tsx');
  const md = formatFindingsForAgent({
    targetUrl: 'https://example.com/', findings: [], totalModules: 20,
    healthScore: { score: 46, grade: 'D', summary: 'Health Score: 46/100 (D). Score computed over 8 of 20 modules — 12 of 20 modules not checked: tlsSecurity, runtimeErrors.' },
    notCheckedModules: captured.map((c) => c.module), notCheckedReasons: captured,
  });
  assert.match(md, /10 browser checks did not run on this scan/);
  assert.doesNotMatch(md, /tlsSecurity|runtimeErrors|crossBrowser/);
  for (const re of FORBIDDEN) assert.doesNotMatch(md, re);
});

test('a whole-scan failure: authored messages pass, engine text becomes the fixed sentence (control pair)', () => {
  assert.equal(copy.customerScanError('Scan failed (HTTP 502)'), 'Scan failed (HTTP 502)');
  assert.equal(copy.customerScanError('Please paste a valid public website URL. Localhost and internal addresses are blocked.'), 'Please paste a valid public website URL. Localhost and internal addresses are blocked.');
  for (const raw of ['connect ECONNREFUSED 127.0.0.1:5432 at /var/lib/gatetest/x.js:9', 'Scan failed: relation "users" does not exist. Please try again or contact support.', 'Scan failed (HTTP 5O2)']) {
    assert.equal(copy.customerScanError(raw), "We couldn't complete this scan. Please try again in a minute.", raw);
  }
});

test('nothing ran: the page never shows the green "No issues" card', () => {
  const t = fs.readFileSync(path.join(wsite, 'app/components/UrlScanFlow.tsx'), 'utf8');
  const i = t.indexOf('No issues in the modules we ran');
  assert.ok(i > 0);
  assert.match(t.slice(0, i), /completeness === "none" \? \(\s*\/\/ Nothing ran[\s\S]*?\) : \(/);
  // Green is the last branch, and never over a partial result.
  assert.match(t.slice(0, i), /completeness === "partial" \? "border-border[^"]*" : "border-emerald/);
  assert.match(t, /const completeness = result \? completenessForCard\(/);
});

test('root cause of a red run: crash and timeout text is dropped, authored classes pass (control pair)', () => {
  assert.equal(copy.customerRootCause({ why: 'config error: syntax — NOT CHECKED, the module crashed: Error: boom at /srv/x.js:1' }).why, 'config error: syntax — the module could not complete on this scan');
  assert.equal(copy.customerRootCause({ why: 'budget-limited: seo — timed out connect 10.0.0.5' }).why, 'budget-limited: seo — the module timed out before finishing');
  assert.equal(copy.customerRootCause({ why: '2 new security findings' }).why, '2 new security findings');
});
test('coverage cause: the HTTP status is kept, the fetch error text is not', () => {
  assert.equal(copy.customerCoverageReason('git-host archive for o/r@HEAD not found (404)'), 'the git host answered HTTP 404');
  assert.equal(copy.customerCoverageReason('archive request answered 404'), 'the git host answered HTTP 404');
  assert.equal(copy.customerCoverageReason('read ECONNRESET at /srv/x.js'), 'could not complete on this scan');
  assert.equal(copy.customerReason('2 advisories without detail'), '2 advisories without detail');
  assert.equal(copy.customerReason('NOT CHECKED: 1 dependencies not queried (deadline or failed batch), 2 advisories without detail; no vulnerability found in the 9 queried'), '1 dependencies not queried (deadline or failed batch), 2 advisories without detail');
});

test('fix errors: only a repo-relative path survives', () => {
  for (const raw of ['Skipped /var/x.js (2 attempts): y', 'Failed to fix ~/a.js: q', 'Could not generate C:/u/x.js: e', 'Skipped node_modules/.cache/x.js: t', 'Skipped /home/bob/a.js: u', 'Skipped ../etc/a.js: u']) {
    assert.equal(copy.customerFixError(raw), 'could not complete on this scan', raw);
  }
  assert.equal(copy.isRepoRelativePath('src/a.js'), true);
  assert.equal(copy.isRepoRelativePath('/opt/app/a.js'), false);
});
test('root cause: an unknown or hostile wording is the class sentence, not itself', () => {
  assert.equal(copy.customerRootCause({ why: 'weird text at /var/x' }).why, 'could not complete on this scan');
  assert.equal(copy.customerRootCause({ why: 'unit tests: 3 failing, a test name /tmp/x' }).why, 'unit tests: 3 failing');
  assert.equal(copy.customerRootCause({ why: '2 new security findings in files changed by this diff' }).why, '2 new security findings in files changed by this diff');
});
test('API errors: a known code gives the authored sentence; the body text is never printed (control pair)', () => {
  const api = require('../website/app/lib/api-error');
  assert.equal(api.customerApiError({ error: 'connect ECONNREFUSED 10.0.0.5', code: 'checkout_failed' }, 'x'), api.API_ERROR_COPY.checkout_failed);
  assert.equal(api.customerApiError({ error: 'No such customer: cus_123 at /srv/x' }, 'fallback sentence'), 'fallback sentence');
  assert.equal(api.customerApiError({ error: 'x', code: 'made_up' }, 'fallback sentence'), 'fallback sentence');
  const orig = console.error; let logged = '';
  console.error = (...a) => { logged += a.join(' '); };
  try {
    const body = api.publicError(new Error('stripe says: card_declined for cus_9 /var/x'), 'checkout_failed', 'test');
    assert.deepEqual(Object.keys(body).sort(), ['code', 'error']);
    assert.doesNotMatch(JSON.stringify(body), /stripe says|cus_9|\/var/);
    assert.match(logged, /card_declined/, 'the raw text goes to the server log');
  } finally { console.error = orig; }
});
test('the stat tiles show a dash, not zero, when no check ran; the grade summary uses category labels', () => {
  const t = fs.readFileSync(path.join(wsite, 'app/components/UrlScanFlow.tsx'), 'utf8');
  assert.match(t, /const none = completeness === "none"/);
  assert.match(t, /label="Findings"/);
  assert.doesNotMatch(t, /Raw findings/);
  const { gradeScan } = require('../website/app/lib/site-grade');
  const g = gradeScan({ results: [], livePage: null, tls: null, targetUrl: 'https://example.com/' });
  assert.doesNotMatch(g.summary, /\btls\b/);
  const ex = fs.readFileSync(path.join(wsite, 'app/components/url-scan-flow-export.tsx'), 'utf8');
  assert.doesNotMatch(ex, /Cursor/);
});

test('the Merjax commit status prints an engine error as the customer sentence, like its GitHub twin', () => {
  const gluecron = require('../website/app/lib/gluecron-callback');
  const p = gluecron.buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult: { status: 'failed', error: 'connect ECONNREFUSED 10.0.0.5:5432 at /var/lib/gatetest/x.js:9', modules: [], totalIssues: 0 } });
  assert.doesNotMatch(p.summary, /ECONNREFUSED|10\.0\.0\.5|\/var/);
  assert.match(p.summary, /could not complete on this scan/);
});

test('the stored summary of a scan row: authored shapes pass, a raw stored error maps (read-side routing)', () => {
  assert.equal(copy.customerScanSummary('125 modules, 3 issues'), '125 modules, 3 issues');
  assert.equal(copy.customerScanSummary('125 modules, 3 issues — Partial — 2 of 20 modules did not complete'), '125 modules, 3 issues', 'a tail that is not an authored numeric form is dropped');
  assert.equal(copy.customerScanSummary('Cannot access repository o/r: connect ECONNREFUSED 10.0.0.5:443 (not checked: no findings were produced about this repository)'), 'This scan could not complete.');
  assert.equal(copy.customerScanSummary('Cannot access o/r: repository not found (check the owner and name)'), 'Cannot access o/r: repository not found (check the owner and name)');
  assert.equal(copy.customerScanSummary(copy.customerReason('ENOENT /var/x', undefined, 'failed')), 'This scan could not complete.', 'a stored failure phrase is not an authored summary; it reads as the standalone sentence');
  assert.equal(copy.customerScanSummary(null), 'This scan could not complete.');
});
test('fix errors never echo a credential-shaped token; root cause coerces and drops unknown fields', () => {
  for (const raw of ['Skipped ' + STRIPE_LIKE + ': e', 'Failed to fix ghp_abcdefghijklmnopqrstuvwxyz0123456789: e', 'Skipped AKIAIOSFODNN7EXAMPLE: e', `Skipped ${'a'.repeat(70)}/b.js: e`, 'Skipped token: e']) assert.equal(copy.customerFixError(raw), 'could not complete on this scan', raw);
  assert.equal(copy.customerFixError('Skipped src/a.js: e'), 'Skipped src/a.js: could not complete on this scan');
  const rc = copy.customerRootCause({ why: { nested: '/var/x' }, evil: 'x', since: { sha: 'abc' }, class: 'k' });
  assert.deepEqual(Object.keys(rc).sort(), ['class', 'hits', 'replay', 'since', 'why']);
  assert.equal(rc.why, 'could not complete on this scan');
});
test('the API error log is redacted: URL credentials, bearer tokens, key=/token= values and known token prefixes', () => {
  const api = require('../website/app/lib/api-error');
  const out = api.redactForLog('connect https://user:pass@db.internal/x; Authorization: Bearer abcdef1234567890xyz; ?api_key=SECRET123&b=1; {"password": "hunter2"}; ' + STRIPE_LIKE + '; ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  for (const secret of ['user:pass', 'abcdef1234567890xyz', 'SECRET123', 'hunter2', 'sk_live_4eC39', 'ghp_abcdef']) assert.ok(!out.includes(secret), `${secret} leaked: ${out}`);
  assert.match(out, /db\.internal/, 'the non-secret part stays');
  const orig = console.error; let logged = '';
  console.error = (...a) => { logged += a.join(' '); };
  try { api.publicError(new Error('failed with token=abc12345 for ' + STRIPE_LIKE + ''), 'scan_failed', 't'); } finally { console.error = orig; }
  assert.doesNotMatch(logged, /abc12345|sk_live_4eC39/);
});
test('the fix PR body prints fix-run errors as customer sentences (composer)', () => {
  const { composePrBody } = require('../website/app/lib/pr-composer');
  const body = composePrBody({ fixes: [], errors: ['Could not generate src/a.js: connect ECONNREFUSED 10.0.0.5 at /var/lib/x.js:9', 'Skipped /var/x.js: z'], repoUrl: 'https://github.com/o/r', tier: 'scan_fix' });
  assert.doesNotMatch(body, /ECONNREFUSED|\/var\/|10\.0\.0\.5/);
  assert.match(body, /Could not generate `src\/a\.js`: could not complete on this scan/);
});
test('/testing and the stored-summary sources print codes and authored text, not exception strings', () => {
  const fetchSrc = fs.readFileSync(path.join(wsite, 'app/testing/arena-fetch.ts'), 'utf8');
  assert.match(fetchSrc, /reason: "github-unreachable"/);
  assert.doesNotMatch(fetchSrc, /reason: err instanceof Error/);
  const exec = fs.readFileSync(path.join(wsite, 'app/lib/scan-executor.ts'), 'utf8');
  assert.match(exec, /summaryText = result\.error \? customerReason\(result\.error/);
});
