'use strict';

// Doctrine 1 and 6: a live module that could not look says NOT CHECKED, a module
// that looked and found nothing says clean. Each case below is a control pair:
// the refused / unreachable / unavailable page, and the page that was loaded
// and inspected right beside it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const { accessBlock, unreachableReason, pageTitle } = require('../src/modules/live-access');
const RuntimeErrorsModule = require('../src/modules/runtime-errors');
const ConsoleErrorsModule = require('../src/modules/console-errors');
const FormTestingModule = require('../src/modules/form-testing');
const MobileRenderingModule = require('../src/modules/mobile-rendering');
const ExplorerModule = require('../src/modules/explorer');
const ChaosModule = require('../src/modules/chaos');
const InteractiveElementsModule = require('../src/modules/interactive-elements');
const MutationModule = require('../src/modules/mutation');
const LintModule = require('../src/modules/lint');
const AiGuardrailsModule = require('../src/modules/ai-guardrails');

function recorder() {
  const checks = [];
  return { checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } };
}
const notChecked = (r) => r.checks.filter((c) => c.notChecked === true);
const noUrlConfig = { getModuleConfig: () => ({}), get: () => undefined };

// ── the one definition of "the site would not let us look" ───────────────

test('accessBlock: refused, rate limited, challenged and challenge-titled pages are blocked', () => {
  assert.match(accessBlock({ status: 403 }), /refused/);
  assert.match(accessBlock({ status: 429 }), /rate-limited/);
  assert.match(accessBlock({ status: 503, headers: { 'cf-mitigated': 'challenge' } }), /bot challenge/);
  assert.match(accessBlock({ status: 200, title: 'Just a moment...' }), /challenge page/);
});

test('accessBlock control: a served page, and an ordinary 404 / 500, are not "blocked"', () => {
  assert.equal(accessBlock({ status: 200, headers: {}, title: 'Home - Acme' }), null);
  assert.equal(accessBlock({ status: 404 }), null);
  assert.equal(accessBlock({ status: 500, headers: {} }), null);
  assert.equal(accessBlock({}), null);
});

test('pageTitle never throws (a closed page has no title)', async () => {
  assert.equal(await pageTitle({ title: async () => 'x' }), 'x');
  assert.equal(await pageTitle({ title: async () => { throw new Error('closed'); } }), '');
  assert.equal(await pageTitle({}), '');
});

test('unreachableReason names the url and the first line of the error', () => {
  const r = unreachableReason('https://x.test/', 'net::ERR_NAME_NOT_RESOLVED\n  at foo');
  assert.match(r, /https:\/\/x\.test\//);
  assert.match(r, /ERR_NAME_NOT_RESOLVED/);
  assert.doesNotMatch(r, /at foo/);
});

// ── runtimeErrors ────────────────────────────────────────────────────────

const captured = (over) => ({
  pageErrors: [], consoleErrors: [], consoleWarnings: [], requestFailures: [], cspViolations: [],
  mixedContent: [], hydration: [], deprecations: [], navigationFailure: null, finalUrl: 'https://x.test/',
  status: 200, headers: {}, title: 'Home', memoryLeak: null, ...over,
});

test('runtimeErrors: an unreachable page is NOT CHECKED, not an error finding', () => {
  const r = recorder();
  new RuntimeErrorsModule()._reportCaptured(r, captured({ navigationFailure: 'net::ERR_CONNECTION_REFUSED' }), 'https://x.test/');
  assert.equal(notChecked(r).length, 1);
  assert.match(notChecked(r)[0].message, /could not be loaded/);
  assert.equal(r.checks.filter((c) => c.severity === 'error').length, 0);
});

test('runtimeErrors: a 403 and a challenge page are NOT CHECKED', () => {
  for (const over of [{ status: 403 }, { status: 429 }, { status: 200, title: 'Attention Required! | Cloudflare' }]) {
    const r = recorder();
    new RuntimeErrorsModule()._reportCaptured(r, captured(over), 'https://x.test/');
    assert.equal(notChecked(r).length, 1, JSON.stringify(over));
    assert.equal(r.checks.length, 1);
  }
});

test('runtimeErrors control: a page that loaded and was inspected is clean, with no not-checked', () => {
  const r = recorder();
  new RuntimeErrorsModule()._reportCaptured(r, captured({}), 'https://x.test/');
  assert.equal(notChecked(r).length, 0);
  assert.ok(r.checks.some((c) => c.name === 'runtime-errors:summary' && c.passed === true));
});

test('runtimeErrors control: a real 500 is still a finding, not "not checked"', () => {
  const r = recorder();
  new RuntimeErrorsModule()._reportCaptured(r, captured({ status: 500 }), 'https://x.test/');
  assert.equal(notChecked(r).length, 0);
  assert.ok(r.checks.some((c) => c.name === 'runtime-errors:initial-status' && c.passed === false));
});

// ── consoleErrors ────────────────────────────────────────────────────────

test('consoleErrors: no page loaded is NOT CHECKED and names why; one loaded page is a clean summary', () => {
  const m = new ConsoleErrorsModule();
  const none = recorder();
  m._report(none, { findings: new Map(), pagesVisited: 0, noisySuppressed: 0, startIssue: 'the site refused the scan (HTTP 403)' }, 'https://x.test/');
  assert.equal(notChecked(none).length, 1);
  assert.match(notChecked(none)[0].message, /HTTP 403/);
  assert.ok(!none.checks.some((c) => c.name === 'console-errors:summary'));

  const some = recorder();
  m._report(some, { findings: new Map(), pagesVisited: 1, noisySuppressed: 0, startIssue: null }, 'https://x.test/');
  assert.equal(notChecked(some).length, 0);
  assert.ok(some.checks.some((c) => c.name === 'console-errors:summary' && c.passed === true));
});

function fakeBrowser(status, title) {
  const page = {
    on() {}, removeListener() {}, waitForTimeout: async () => {}, $$eval: async () => [],
    goto: async () => ({ status: () => status, headers: () => ({}) }),
    title: async () => title,
  };
  return { newContext: async () => ({ newPage: async () => page, close: async () => {} }) };
}

test('consoleErrors._crawl: a 403 start page and a challenge-titled 200 are not counted as visited', async () => {
  for (const [status, title] of [[403, 'Forbidden'], [200, 'Just a moment...']]) {
    const stats = await new ConsoleErrorsModule()._crawl(fakeBrowser(status, title), 'https://x.test/', { maxPages: 1 });
    assert.equal(stats.pagesVisited, 0, `${status} ${title}`);
    assert.ok(stats.startIssue, 'the reason is carried to the report');
  }
});

test('consoleErrors._crawl control: a normal 200 page is visited with no start issue', async () => {
  const stats = await new ConsoleErrorsModule()._crawl(fakeBrowser(200, 'Home'), 'https://x.test/', { maxPages: 1 });
  assert.equal(stats.pagesVisited, 1);
  assert.equal(stats.startIssue, null);
});

// ── formTesting and mobileRendering ──────────────────────────────────────

test('formTesting: zero pages loaded is NOT CHECKED; a loaded page keeps its summary', () => {
  const m = new FormTestingModule();
  const base = { formsChecked: 0, silentFailures: [], submitErrors: [], possibleErrors: [], successes: [], skippedPayment: [], skippedAuth: [], skippedCaptcha: [], skippedDestructive: [] };
  const none = recorder();
  m._report(none, { ...base, pagesLoaded: 0, startIssue: 'HTTP 500' }, 'https://x.test/');
  assert.equal(notChecked(none).length, 1);
  assert.match(notChecked(none)[0].message, /HTTP 500/);
  const some = recorder();
  m._report(some, { ...base, pagesLoaded: 1, startIssue: null }, 'https://x.test/');
  assert.equal(notChecked(some).length, 0);
  assert.ok(some.checks.some((c) => c.name === 'form-testing:summary'));
});

test('mobileRendering: nothing loaded is NOT CHECKED, never "no horizontal overflow"; a checked page is clean', () => {
  const m = new MobileRenderingModule();
  const base = { overflow: [], clipped: [], tinyText: [], exempted: [] };
  const none = recorder();
  m._report(none, { ...base, pageErrors: [{ error: 'HTTP 403' }], pagesChecked: 0 }, 'https://x.test/');
  assert.equal(notChecked(none).length, 1);
  assert.ok(!none.checks.some((c) => c.name === 'mobile-rendering:overflow'));
  const some = recorder();
  m._report(some, { ...base, pageErrors: [], pagesChecked: 2 }, 'https://x.test/');
  assert.equal(notChecked(some).length, 0);
  assert.ok(some.checks.some((c) => c.name === 'mobile-rendering:overflow' && c.passed === true));
});

// ── interactiveElements: a blocked start page is named ───────────────────

test('interactiveElements._report: a blocked start page is NOT CHECKED and says it was blocked', () => {
  const r = recorder();
  new InteractiveElementsModule()._report(r, {
    pagesVisited: 0, linksChecked: 0, buttonsChecked: 0, brokenLinks: [], deadButtons: [], hoverOnlyButtons: [],
    buttonErrors: [], skippedDestructive: [], pageErrors: [],
    unreachablePages: [{ url: 'https://x.test/', status: 200, blocked: 'the site answered a scanner with a bot challenge page' }],
  }, 'https://x.test/');
  assert.equal(notChecked(r).length, 1);
  assert.match(notChecked(r)[0].message, /bot challenge/);
});

// ── explorer and chaos: a page that never loads ──────────────────────────

test('explorer: a start page that never loads is NOT CHECKED, not a blocking finding', async () => {
  const page = {
    on() {}, waitForTimeout: async () => {}, url: () => 'https://x.test/',
    goto: async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED'); },
    title: async () => '',
  };
  const browser = { newContext: async () => ({ newPage: async () => page, close: async () => {} }), close: async () => {} };
  const fakePlaywright = { chromium: { launch: async () => browser } };
  const Module = require('node:module');
  const original = Module._load;
  Module._load = function (request, ...rest) { return request === 'playwright' ? fakePlaywright : original.call(this, request, ...rest); };
  const r = recorder();
  try {
    const cfg = { getModuleConfig: () => ({ url: 'https://x.test/', viewports: [{ width: 800, height: 600, name: 'desktop' }] }), get: () => undefined, projectRoot: makeTempDir('gt-nc-explorer-') };
    await new ExplorerModule().run(r, cfg);
  } finally { Module._load = original; }
  assert.equal(notChecked(r).length, 1);
  assert.match(notChecked(r)[0].message, /ERR_NAME_NOT_RESOLVED/);
  assert.equal(r.checks.filter((c) => c.passed === false && c.severity !== 'info' && !c.notChecked).length, 0);
});

test('chaos._preflight: unreachable and refused pages are reported; a served page is null', async () => {
  const mk = (goto, title = 'Home') => ({ newContext: async () => ({ newPage: async () => ({ goto, title: async () => title }), close: async () => {} }) });
  const m = new ChaosModule();
  assert.match(await m._preflight(mk(async () => { throw new Error('timeout 30000ms'); }), 'https://x.test/'), /could not be loaded/);
  assert.match(await m._preflight(mk(async () => ({ status: () => 403, headers: () => ({}) })), 'https://x.test/'), /refused/);
  assert.equal(await m._preflight(mk(async () => ({ status: () => 200, headers: () => ({}) })), 'https://x.test/'), null);
});

// ── mutation, lint, aiGuardrails ─────────────────────────────────────────

test('mutation: no test framework is NOT CHECKED, not a passing "skipping"', async () => {
  const dir = makeTempDir('gt-nc-mutation-');
  const r = recorder();
  await new MutationModule().run(r, { projectRoot: dir, getModuleConfig: () => ({}) });
  assert.equal(notChecked(r).length, 1);
  assert.match(notChecked(r)[0].message, /No test framework/);
  assert.ok(!r.checks.some((c) => c.passed === true && !c.notChecked));
});

test('lint: JS with no ESLint configuration keeps its warning AND says NOT CHECKED; a non-JS tree has neither', async () => {
  const withJs = makeTempDir('gt-nc-lint-js-');
  fs.writeFileSync(path.join(withJs, 'a.js'), 'var a = 1;\n');
  const r = recorder();
  await new LintModule().run(r, { projectRoot: withJs });
  const warn = r.checks.find((c) => c.name === 'lint:eslint-config');
  assert.ok(warn && warn.passed === false && warn.severity === 'warning', 'the warning is kept at the same severity (gate outcome unchanged)');
  assert.equal(notChecked(r).length, 1);
  assert.match(notChecked(r)[0].message, /not linted/);

  const noJs = makeTempDir('gt-nc-lint-nojs-');
  const r2 = recorder();
  await new LintModule().run(r2, { projectRoot: noJs });
  assert.equal(notChecked(r2).length, 0);
});

test('aiGuardrails: no endpoint is NOT CHECKED', async () => {
  const saved = process.env.GATETEST_AI_GUARDRAILS_ENDPOINT;
  delete process.env.GATETEST_AI_GUARDRAILS_ENDPOINT;
  try {
    const r = recorder();
    await new AiGuardrailsModule().run(r, noUrlConfig);
    assert.equal(notChecked(r).length, 1);
  } finally {
    if (saved !== undefined) process.env.GATETEST_AI_GUARDRAILS_ENDPOINT = saved;
  }
});
