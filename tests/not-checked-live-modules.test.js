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
  assert.match(accessBlock({ status: 429 }), /rate-limited/);
  assert.match(accessBlock({ status: 403, headers: { 'cf-mitigated': 'challenge' } }), /bot challenge/);
  assert.match(accessBlock({ status: 503, headers: { 'cf-mitigated': 'challenge' } }), /bot challenge/);
  assert.match(accessBlock({ status: 403, headers: { 'x-amzn-waf-action': 'challenge' } }), /bot challenge/);
  assert.match(accessBlock({ status: 403, headers: { 'set-cookie': '__cf_chl_tk=abc; path=/' } }), /bot challenge/);
  assert.match(accessBlock({ status: 403, headers: { server: 'cloudflare' }, title: 'Just a moment…' }), /challenge page/);
  assert.match(accessBlock({ status: 403, title: 'Just a moment...' }), /challenge page/);
});

test('accessBlock control: a served page, and an ordinary 404 / 500, are not "blocked"', () => {
  assert.equal(accessBlock({ status: 200, headers: {}, title: 'Home - Acme' }), null);
  assert.equal(accessBlock({ status: 403, headers: { server: 'nginx' }, title: 'Forbidden' }), null, 'a plain 403 is a finding');
  assert.equal(accessBlock({ status: 403, headers: { server: 'cloudflare' }, title: 'Dashboard' }), null, 'a CDN server header alone is not a challenge');
  assert.equal(accessBlock({ status: 403, headers: { server: 'AkamaiGHost' } }), null);
  assert.equal(accessBlock({ status: 503, headers: { server: 'cloudflare' }, title: 'Down for maintenance' }), null, 'a CDN maintenance 503 is a finding');
  assert.equal(accessBlock({ status: 200, headers: {}, title: 'Access Denied Policy - Our Docs' }), null, 'a 2xx title never blocks');
  assert.equal(accessBlock({ status: 404 }), null);
  assert.equal(accessBlock({ status: 500, headers: {} }), null);
  assert.equal(accessBlock({}), null);
});

test('pageTitle never throws (a closed page has no title)', async () => {
  assert.equal(await pageTitle({ title: async () => 'x' }), 'x');
  assert.equal(await pageTitle({ title: async () => { throw new Error('closed'); } }), '');
  assert.equal(await pageTitle({}), '');
});

test('unreachableReason names the url and not the error text', () => {
  const r = unreachableReason('https://x.test/', 'net::ERR_NAME_NOT_RESOLVED\n  at foo');
  assert.match(r, /https:\/\/x\.test\//);
  assert.doesNotMatch(r, /ERR_NAME_NOT_RESOLVED/);
  assert.doesNotMatch(r, /at foo/);
});

// ── runtimeErrors ────────────────────────────────────────────────────────

const captured = (over) => ({
  pageErrors: [], consoleErrors: [], consoleWarnings: [], requestFailures: [], cspViolations: [],
  mixedContent: [], hydration: [], deprecations: [], navigationFailure: null, finalUrl: 'https://x.test/',
  status: 200, headers: {}, title: 'Home', memoryLeak: null, ...over,
});

test('runtimeErrors: an unreachable page stays an error finding (a down site is a finding)', () => {
  const r = recorder();
  new RuntimeErrorsModule()._reportCaptured(r, captured({ navigationFailure: 'net::ERR_CONNECTION_REFUSED' }), 'https://x.test/');
  assert.equal(notChecked(r).length, 0);
  const nav = r.checks.find((c) => c.name === 'runtime-errors:navigation');
  assert.ok(nav && nav.passed === false && nav.severity === 'error');
  // The sentence is authored; the browser's raw reason is the check's diagnostic (src/core/diagnostic.js).
  assert.equal(nav.message, 'Page failed to load.');
  assert.match(nav.diagnostic, /net::ERR_CONNECTION_REFUSED/);
});

test('runtimeErrors: a 429 and a challenge-signalled 403 are NOT CHECKED; a plain 403 is a finding', () => {
  for (const over of [{ status: 429 }, { status: 403, headers: { 'cf-mitigated': 'challenge' } }, { status: 403, title: 'Attention Required! | Cloudflare' }]) {
    const r = recorder();
    new RuntimeErrorsModule()._reportCaptured(r, captured(over), 'https://x.test/');
    assert.equal(notChecked(r).length, 1, JSON.stringify(over));
    assert.equal(r.checks.length, 1);
    assert.match(notChecked(r)[0].message, /nothing was inspected/);
  }
  const plain = recorder();
  new RuntimeErrorsModule()._reportCaptured(plain, captured({ status: 403 }), 'https://x.test/');
  assert.equal(notChecked(plain).length, 0);
  assert.ok(plain.checks.some((c) => c.name === 'runtime-errors:initial-status' && c.passed === false));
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
  m._report(none, { findings: new Map(), pagesVisited: 0, noisySuppressed: 0, start: { refused: 'the site rate-limited the scan (HTTP 429)' } }, 'https://x.test/');
  assert.equal(notChecked(none).length, 1);
  assert.match(notChecked(none)[0].message, /the start page did not load \(the site rate-limited the scan \(HTTP 429\)\)/);
  assert.ok(!none.checks.some((c) => c.name === 'console-errors:summary'));

  // Down, with nothing recorded: NOT CHECKED with the status or error class, never a pass.
  const down = recorder();
  m._report(down, { findings: new Map(), pagesVisited: 0, noisySuppressed: 0, start: { status: 500 } }, 'https://x.test/');
  assert.match(notChecked(down)[0].message, /the start page did not load \(HTTP 500\)/);
  const refused = recorder();
  m._report(refused, { findings: new Map(), pagesVisited: 0, noisySuppressed: 0, start: { error: 'net::ERR_CONNECTION_REFUSED\n at x' } }, 'https://x.test/');
  assert.match(notChecked(refused)[0].message, /the start page did not load — console output was not checked/);
  assert.doesNotMatch(notChecked(refused)[0].message, /ERR_CONNECTION_REFUSED/);
  assert.match(notChecked(refused)[0].diagnostic, /net::ERR_CONNECTION_REFUSED/);

  // Down, WITH console errors recorded from the error page: the finding main reported stands.
  const erroring = recorder();
  m._report(erroring, { findings: new Map([['f', { text: 'Failed to load resource: 500', severity: 'error', pages: new Set(['https://x.test/']) }]]), pagesVisited: 0, noisySuppressed: 0, start: { status: 500 } }, 'https://x.test/');
  assert.equal(notChecked(erroring).length, 0);
  assert.ok(erroring.checks.some((c) => c.name === 'console-errors:errors' && c.passed === false && c.severity === 'error'));

  const some = recorder();
  m._report(some, { findings: new Map(), pagesVisited: 1, noisySuppressed: 0, start: null }, 'https://x.test/');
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

test('consoleErrors._crawl: a 4xx/5xx start page is not counted as visited', async () => {
  for (const [status, title] of [[403, 'Forbidden'], [429, 'Too Many Requests'], [500, 'Error']]) {
    const stats = await new ConsoleErrorsModule()._crawl(fakeBrowser(status, title), 'https://x.test/', { maxPages: 1 });
    assert.equal(stats.pagesVisited, 0, `${status} ${title}`);
    assert.ok(stats.start, 'how the start page ended is carried to the report');
  }
});

test('consoleErrors._crawl control: a normal 200 page is visited with no start issue', async () => {
  const stats = await new ConsoleErrorsModule()._crawl(fakeBrowser(200, 'Home'), 'https://x.test/', { maxPages: 1 });
  assert.equal(stats.pagesVisited, 1);
  assert.equal(stats.start, null);
});

// ── formTesting and mobileRendering ──────────────────────────────────────

test('formTesting: zero pages loaded is NOT CHECKED; a loaded page keeps its summary', () => {
  const m = new FormTestingModule();
  const base = { formsChecked: 0, silentFailures: [], submitErrors: [], possibleErrors: [], successes: [], skippedPayment: [], skippedAuth: [], skippedCaptcha: [], skippedDestructive: [] };
  const none = recorder();
  m._report(none, { ...base, pagesLoaded: 0, start: { status: 500 } }, 'https://x.test/');
  assert.equal(notChecked(none).length, 1);
  assert.match(notChecked(none)[0].message, /the start page did not load \(HTTP 500\)/);
  const some = recorder();
  m._report(some, { ...base, pagesLoaded: 1, start: null }, 'https://x.test/');
  assert.equal(notChecked(some).length, 0);
  assert.ok(some.checks.some((c) => c.name === 'form-testing:summary'));
});

test('mobileRendering: a refusal is NOT CHECKED, never "no horizontal overflow"; a load error keeps its warning; a checked page is clean', () => {
  const m = new MobileRenderingModule();
  const base = { overflow: [], clipped: [], tinyText: [], exempted: [], refused: [] };
  const none = recorder();
  m._report(none, { ...base, refused: [{ reason: 'the site rate-limited the scan (HTTP 429)' }], pageErrors: [], pagesChecked: 0 }, 'https://x.test/');
  assert.equal(notChecked(none).length, 1);
  assert.match(notChecked(none)[0].message, /rate-limited/);
  assert.ok(!none.checks.some((c) => c.name === 'mobile-rendering:overflow'));
  const down = recorder();
  m._report(down, { ...base, pageErrors: [{ error: 'net::ERR_CONNECTION_REFUSED' }], pagesChecked: 0 }, 'https://x.test/');
  assert.equal(notChecked(down).length, 0);
  assert.ok(down.checks.some((c) => c.name === 'mobile-rendering:page-errors' && c.passed === false && c.severity === 'warning'));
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

test('explorer: a start page that never loads is still a blocking page-error finding (a down site is a finding)', async () => {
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
  assert.equal(notChecked(r).length, 0);
  const err = r.checks.find((c) => c.name === 'explorer:desktop:page-error');
  assert.ok(err && err.passed === false);
  assert.doesNotMatch(JSON.stringify(err.details), /ERR_NAME_NOT_RESOLVED/);
  assert.match(err.diagnostic, /ERR_NAME_NOT_RESOLVED/);
});

test('chaos._preflight: a refusal is reported; a down or erroring page is null (the chaos tests report it)', async () => {
  const mk = (goto, title = 'Home') => ({ newContext: async () => ({ newPage: async () => ({ goto, title: async () => title }), close: async () => {} }) });
  const m = new ChaosModule();
  assert.equal(await m._preflight(mk(async () => { throw new Error('timeout 30000ms'); }), 'https://x.test/'), null);
  assert.equal(await m._preflight(mk(async () => ({ status: () => 403, headers: () => ({}) })), 'https://x.test/'), null, 'plain 403');
  assert.match(await m._preflight(mk(async () => ({ status: () => 429, headers: () => ({}) })), 'https://x.test/'), /rate-limited/);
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

test('lint: JS with no ESLint configuration says NOT CHECKED once, with the hint; a non-JS tree says nothing', async () => {
  const withJs = makeTempDir('gt-nc-lint-js-');
  fs.writeFileSync(path.join(withJs, 'a.js'), 'var a = 1;\n');
  const r = recorder();
  await new LintModule().run(r, { projectRoot: withJs });
  assert.equal(r.checks.length, 1, 'one note for one fact');
  assert.equal(r.checks.some((c) => c.name === 'lint:eslint-config'), false);
  assert.equal(notChecked(r).length, 1);
  assert.match(notChecked(r)[0].message, /not linted/);
  assert.match(notChecked(r)[0].message, /npx eslint --init/);
  assert.notEqual(r.checks[0].severity, 'error', 'it never blocks (same gate outcome as the old warning)');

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
