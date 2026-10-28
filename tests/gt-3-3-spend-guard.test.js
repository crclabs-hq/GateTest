'use strict';

/**
 * GT-3.3: every automatic caller that spends GateTest's own AI key sits under
 * the daily server-key ceiling (website/app/lib/server-spend-guard.js) and books
 * what it spent. Call sites closed here: /api/scan/ci-fix, watch auto-fix
 * (/api/watches/tick), the hosted AI review module (scan-modules/ai.ts), the HN
 * reply drafter and the admin AI health probe. /api/scan/fix books its real
 * tokens (BYOK never counted).
 *
 * Each call site gets the same control pair, run for real (the route or module
 * is transpiled and executed; only the database and the network edge are
 * doubles):
 *   - under the ceiling: the AI step runs and a ledger row is written;
 *   - at the ceiling: NO model call, the outcome is "not checked: daily AI
 *     budget reached", it is recorded, and the deterministic part still ran;
 *   - ceiling unset: today's behaviour (no ceiling, the call goes through);
 *   - ceiling "0": fails closed, no model call.
 */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const { loadRoute, ROOT } = require('./helpers/route-harness');
const guard = require('../website/app/lib/server-spend-guard');

const ENV_KEYS = [
  'GATETEST_DAILY_API_BUDGET_USD', 'DATABASE_URL', 'CRON_SECRET', 'GITHUB_TOKEN',
  'GATETEST_GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'GATETEST_PUBLIC_BASE_URL', 'NEXT_PUBLIC_BASE_URL',
];
const NOT_CHECKED_TEXT = 'not checked: daily AI budget reached';

// ── doubles ────────────────────────────────────────────────────────────────

/** A Neon-shaped tagged template. Records every statement; answers by shape. */
function makeSql({ spentUsd = 0, watches = [] } = {}) {
  const queries = [];
  const sql = (strings, ...values) => {
    const raw = typeof strings === 'string' ? strings : strings.join('?');
    const text = raw.replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    if (/^(CREATE|ALTER|DROP)/i.test(text)) return Promise.resolve([]);
    if (/^SELECT/i.test(text) && /FROM usage_events/i.test(text)) {
      return Promise.resolve([{
        day: '2026-10-28', surface: 'api', key_owner: 'gatetest', events: 1, modules_run: 0,
        findings_total: 0, findings_blocking: 0, ai_calls: 1, tokens_in: 0, tokens_out: 0, usd_estimated: spentUsd,
      }]);
    }
    if (/^INSERT INTO usage_events/i.test(text)) return Promise.resolve([{ id: queries.length }]);
    if (/FROM watches/i.test(text) && /^SELECT/i.test(text)) return Promise.resolve(watches);
    return Promise.resolve([]);
  };
  sql.unsafe = (text) => sql(String(text));
  sql.queries = queries;
  sql.usageInserts = () => queries.filter((q) => /^INSERT INTO usage_events/i.test(q.text));
  return sql;
}

/** Every `@neondatabase/serverless` load in the process answers with `state.sql`. */
const state = { sql: null };
function installNeon() {
  const realLoad = Module._load;
  Module._load = function load(request, ...rest) {
    if (request === '@neondatabase/serverless') return { neon: () => state.sql };
    return realLoad.call(this, request, ...rest);
  };
  return () => { Module._load = realLoad; };
}

function silence() {
  const w = mock.method(console, 'warn', () => {});
  const e = mock.method(console, 'error', () => {});
  const l = mock.method(console, 'log', () => {});
  return () => { w.mock.restore(); e.mock.restore(); l.mock.restore(); };
}

// ── shared env handling ────────────────────────────────────────────────────

let saved; let restoreNeon; let restoreConsole; let realFetch;
beforeEach(() => {
  saved = {};
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  realFetch = global.fetch;
  restoreConsole = silence();
  state.sql = makeSql();
  restoreNeon = installNeon();
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
  global.fetch = realFetch;
  if (restoreNeon) { restoreNeon(); restoreNeon = null; }
  restoreConsole();
  mock.restoreAll();
});

function withLedger(sqlOpts) {
  state.sql = makeSql(sqlOpts);
  process.env.DATABASE_URL = 'postgres://fake/db';
  return state.sql;
}

// ── the one wording ────────────────────────────────────────────────────────

describe('describeNotChecked: one wording for every caller', () => {
  it('the ceiling reads "not checked: daily AI budget reached" with a stable code', () => {
    assert.deepEqual(guard.describeNotChecked({ allowed: false, reason: 'daily-budget-reached' }),
      { code: 'daily_budget_reached', message: NOT_CHECKED_TEXT });
  });
  it('a misconfigured or unreadable ceiling is NOT worded as "reached" (control)', () => {
    assert.equal(guard.describeNotChecked({ reason: 'misconfigured' }).code, 'budget_misconfigured');
    assert.equal(guard.describeNotChecked({ reason: 'ledger-unavailable' }).code, 'budget_ledger_unavailable');
    assert.equal(guard.describeNotChecked({ reason: 'something-new' }).code, 'budget_not_verified');
    for (const reason of ['misconfigured', 'ledger-unavailable', 'something-new']) {
      assert.notEqual(guard.describeNotChecked({ reason }).message, NOT_CHECKED_TEXT);
      assert.match(guard.describeNotChecked({ reason }).message, /^not checked: /);
    }
  });
});

describe('BYOK is never counted', () => {
  it('a customer-key call writes no ledger row; the same call on our key does (control)', async () => {
    const sql = makeSql();
    const args = { sql, route: '/api/scan/fix', model: 'claude-sonnet-5', inputTokens: 1000, outputTokens: 500 };
    assert.deepEqual(await guard.recordServerSpend({ ...args, isCustomerKey: true }), { recorded: false, reason: 'byok' });
    assert.equal(sql.usageInserts().length, 0);
    assert.equal((await guard.recordServerSpend(args)).recorded, true);
    assert.equal(sql.usageInserts().length, 1);
  });

  it('/api/scan/fix books only through the guard, flagged automatic by the guard\'s own check, and never refuses a paid request', () => {
    const src = fs.readFileSync(path.join(ROOT, 'website/app/api/scan/fix/route.ts'), 'utf8');
    assert.match(src, /isAutomaticFixCaller\(\{ isAdmin, headers: req\.headers \}\)/);
    assert.equal((src.match(/await bookFixSpend\(\{ run: _budgetTracker, automatic: automaticCaller,/g) || []).length, 2, 'both the normal and the 402 ledger writes book through the guard');
    assert.doesNotMatch(src, /recordServerSpend/, 'the route never records directly');
    assert.doesNotMatch(src, /checkServerSpend/, 'the paid fix route books spend; it never refuses a customer for our budget');
  });
});

describe('only the automatic watch fix counts toward the daily total', () => {
  const snap = { callCount: 3, inputTokens: 12000, outputTokens: 4000, byok: false };
  const headers = (v) => ({ get: (k) => (k.toLowerCase() === guard.AUTOMATIC_CALLER_HEADER ? v : null) });

  it('automatic means admin-authenticated AND naming itself; a client-set header alone is not', () => {
    assert.equal(guard.isAutomaticFixCaller({ isAdmin: true, headers: headers(guard.WATCH_AUTO_FIX_CALLER) }), true);
    assert.equal(guard.isAutomaticFixCaller({ isAdmin: false, headers: headers(guard.WATCH_AUTO_FIX_CALLER) }), false, 'header without admin auth');
    assert.equal(guard.isAutomaticFixCaller({ isAdmin: true, headers: headers(null) }), false, 'admin without the header (a manual admin fix)');
    assert.equal(guard.isAutomaticFixCaller({ isAdmin: true, headers: headers('something-else') }), false);
    assert.equal(guard.isAutomaticFixCaller({ isAdmin: true }), false);
  });

  it('a paid customer fix does NOT add to the server-account total; the automatic watch fix does (control pair)', async () => {
    const sql = makeSql();
    const paid = guard.isAutomaticFixCaller({ isAdmin: false, headers: headers(guard.WATCH_AUTO_FIX_CALLER) });
    assert.deepEqual(await guard.bookFixSpend({ sql, automatic: paid, snap, model: 'claude-sonnet-5' }), { recorded: false, reason: 'not-automatic' });
    assert.equal(sql.usageInserts().length, 0, 'paid fix: no server-account row');
    const auto = guard.isAutomaticFixCaller({ isAdmin: true, headers: headers(guard.WATCH_AUTO_FIX_CALLER) });
    const out = await guard.bookFixSpend({ sql, automatic: auto, snap, model: 'claude-sonnet-5' });
    assert.equal(out.recorded, true);
    const rows = sql.usageInserts();
    assert.equal(rows.length, 1);
    assert.ok(rows[0].values.includes(guard.SERVER_ACCOUNT_KEY));
    assert.ok(rows[0].values.includes(12000) && rows[0].values.includes(4000));
  });

  it('one run booked twice (normal path, then the outer BUDGET_EXCEEDED catch) is booked once; later spend books only the delta', async () => {
    const sql = makeSql();
    const run = {};
    const first = await guard.bookFixSpend({ sql, automatic: true, snap, model: 'claude-sonnet-5', run });
    assert.equal(first.recorded, true);
    assert.deepEqual(await guard.bookFixSpend({ sql, automatic: true, snap, model: 'claude-sonnet-5', run }), { recorded: false, reason: 'already-booked' });
    assert.equal(sql.usageInserts().length, 1, 'the same snapshot is never booked twice');
    const grown = { callCount: 5, inputTokens: 20000, outputTokens: 6000, byok: false };
    assert.equal((await guard.bookFixSpend({ sql, automatic: true, snap: grown, model: 'claude-sonnet-5', run })).recorded, true);
    const rows = sql.usageInserts();
    assert.equal(rows.length, 2);
    assert.ok(rows[1].values.includes(8000) && rows[1].values.includes(2000), 'only the delta since the first booking');
    const other = {};
    await guard.bookFixSpend({ sql, automatic: true, snap, model: 'claude-sonnet-5', run: other });
    assert.equal(sql.usageInserts().length, 3, 'a different run is booked in full (control)');
  });

  it('the fix route passes its tracker as the run on both booking sites', () => {
    const src = fs.readFileSync(path.join(ROOT, 'website/app/api/scan/fix/route.ts'), 'utf8');
    assert.equal((src.match(/await bookFixSpend\(\{ run: _budgetTracker, automatic: automaticCaller,/g) || []).length, 2);
  });

  it('a BYOK run is never booked even when automatic, and a run with no calls books nothing', async () => {
    const sql = makeSql();
    assert.equal((await guard.bookFixSpend({ sql, automatic: true, snap: { ...snap, byok: true }, model: 'm' })).reason, 'byok');
    assert.equal((await guard.bookFixSpend({ sql, automatic: true, snap: { ...snap, callCount: 0 }, model: 'm' })).reason, 'no-calls');
    assert.equal(sql.usageInserts().length, 0);
  });
});

// ── /api/scan/ci-fix ───────────────────────────────────────────────────────

describe('/api/scan/ci-fix under the daily ceiling', () => {
  const SHA = 'b'.repeat(40);
  const req = () => ({
    headers: { get: (k) => (k.toLowerCase() === 'authorization' ? 'Bearer cron-secret' : null) },
    json: async () => ({ repository: 'cust/repo', runId: 9, headSha: SHA, headBranch: 'main', workflowName: 'CI' }),
  });
  let POST; let dispatches;

  beforeEach(() => {
    process.env.CRON_SECRET = 'cron-secret';
    process.env.GATETEST_GITHUB_TOKEN = 'operator-token';
    dispatches = [];
    global.fetch = async (url) => { dispatches.push(String(url)); return { status: 204, text: async () => '' }; };
    ({ POST } = loadRoute('website/app/api/scan/ci-fix/route.ts', {}));
  });

  it('under the ceiling: dispatches, and books a ledger row for the dispatch', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 1 });
    const res = await POST(req());
    assert.equal(res.status, 200);
    assert.equal(dispatches.length, 1);
    assert.match(dispatches[0], /ai-ci-fixer-remote\.yml\/dispatches$/);
    const rows = sql.usageInserts();
    assert.equal(rows.length, 1);
    assert.ok(rows[0].values.includes('/api/scan/ci-fix'), 'the row names the route');
  });

  it('at the ceiling: nothing is dispatched, not_checked with daily_budget_reached, recorded, no ledger row', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 10 });
    const res = await POST(req());
    const body = await res.json();
    assert.equal(res.status, 503);
    assert.equal(body.ok, false);
    assert.equal(body.status, 'not_checked');
    assert.equal(body.reason, 'daily_budget_reached');
    assert.match(body.error, new RegExp(NOT_CHECKED_TEXT));
    assert.equal(dispatches.length, 0, 'no workflow, so no model call on a runner');
    assert.equal(sql.usageInserts().length, 0, 'nothing spent, nothing booked');
    const audit = sql.queries.filter((q) => /audit_log/i.test(q.text) && /^INSERT/i.test(q.text));
    assert.equal(audit.length, 1, 'the outcome is recorded');
    assert.ok(audit[0].values.includes('ci_fix.not_checked'));
    assert.ok(JSON.stringify(audit[0].values).includes('daily_budget_reached'));
  });

  it('ceiling unset: no ceiling, dispatches as today', async () => {
    const sql = withLedger({ spentUsd: 9999 });
    const res = await POST(req());
    assert.equal(res.status, 200);
    assert.equal(dispatches.length, 1);
    assert.equal(sql.usageInserts().length, 1);
  });

  it('ceiling "0" fails closed: not dispatched, reason says misconfigured not reached', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0';
    withLedger({});
    const res = await POST(req());
    const body = await res.json();
    assert.equal(res.status, 503);
    assert.equal(body.reason, 'budget_misconfigured');
    assert.equal(dispatches.length, 0);
  });
});

// ── the hosted AI review module ────────────────────────────────────────────

describe('hosted AI review (scan-modules/ai.ts) under the daily ceiling', () => {
  let aiReview; let modelCalls;
  const ctx = { owner: 'o', repo: 'r', files: ['src/api/a.js'], fileContents: [{ path: 'src/api/a.js', content: 'export const x = 1;\n' }] };

  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'sk-server-key';
    modelCalls = 0;
    mock.method(https, 'request', (opts, cb) => {
      modelCalls += 1;
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.write = () => {};
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify({
          usage: { input_tokens: 1000, output_tokens: 200 }, content: [{ type: 'text', text: '[]' }],
        })));
        res.emit('end');
      };
      return req;
    });
    ({ aiReview } = loadRoute('website/app/lib/scan-modules/ai.ts', {}));
  });

  it('under the ceiling: reviews, and books the tokens on the server account', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 1 });
    const out = await aiReview(ctx);
    assert.equal(modelCalls, 1);
    assert.equal(out.skipped, undefined);
    assert.equal(out.tokensIn, 1000);
    const rows = sql.usageInserts();
    assert.equal(rows.length, 1);
    assert.ok(rows[0].values.includes(guard.SERVER_ACCOUNT_KEY), 'booked on the server account, not a customer');
    assert.ok(rows[0].values.includes(1000) && rows[0].values.includes(200));
  });

  it('at the ceiling: no model call; skipped with the not-checked wording; not a finding, not a pass', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 10 });
    const out = await aiReview(ctx);
    assert.equal(modelCalls, 0);
    assert.match(out.skipped, new RegExp(NOT_CHECKED_TEXT));
    assert.equal(out.issues, 0, 'a skipped AI step is never a finding against the customer');
    assert.equal(out.checks, 0, 'and never counts as a check that passed');
    assert.equal(sql.usageInserts().length, 0);
  });

  it('ceiling unset: no ceiling, reviews as today', async () => {
    withLedger({ spentUsd: 9999 });
    const out = await aiReview(ctx);
    assert.equal(modelCalls, 1);
    assert.equal(out.skipped, undefined);
  });

  it('ceiling "0" fails closed', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0';
    withLedger({});
    const out = await aiReview(ctx);
    assert.equal(modelCalls, 0);
    assert.match(out.skipped, /not checked: daily AI budget is misconfigured/);
  });

  it('PAID tier at the ceiling: the review still runs, and books nothing on the server account', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    for (const tier of ['full', 'scan_fix', 'nuclear']) {
      modelCalls = 0;
      const sql = withLedger({ spentUsd: 10 });
      const out = await aiReview({ ...ctx, tier });
      assert.equal(modelCalls, 1, `${tier}: the customer gets the review they paid for`);
      assert.equal(out.skipped, undefined);
      assert.equal(out.tokensIn, 1000, `${tier}: usage still rides on the result for the customer's own meter`);
      assert.equal(sql.usageInserts().length, 0, `${tier}: never booked on the server account`);
      assert.equal(sql.queries.filter((q) => /FROM usage_events/i.test(q.text)).length, 0, `${tier}: the ceiling is not even consulted`);
    }
  });

  it('FREE, WATCH and PLAYGROUND runs at the ceiling are skipped as not checked (control)', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    for (const tier of ['quick', 'quick_shadow', 'deterministic', 'watch', 'playground']) {
      modelCalls = 0;
      const sql = withLedger({ spentUsd: 10 });
      const out = await aiReview({ ...ctx, tier });
      assert.equal(modelCalls, 0, tier);
      assert.match(out.skipped, new RegExp(NOT_CHECKED_TEXT), tier);
      assert.equal(sql.usageInserts().length, 0, tier);
    }
  });

  it('an UNKNOWN or missing tier is gated, and an unpaid run under the ceiling is booked (control)', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    for (const tier of [undefined, '', 'platinum', 'FULL', 42]) {
      modelCalls = 0;
      withLedger({ spentUsd: 10 });
      const out = await aiReview({ ...ctx, tier });
      assert.equal(modelCalls, 0, String(tier));
      assert.match(out.skipped, new RegExp(NOT_CHECKED_TEXT), String(tier));
    }
    modelCalls = 0;
    const sql = withLedger({ spentUsd: 1 });
    await aiReview({ ...ctx, tier: 'quick' });
    assert.equal(modelCalls, 1);
    assert.equal(sql.usageInserts().length, 1, 'an unpaid run under the ceiling is still booked');
  });

  it('runTier tells each module its own tier; a caller\'s ctx.tier claim never wins, and an unknown tier reads as quick', async () => {
    const { runTier, MODULES } = loadRoute('website/app/lib/scan-modules/index.ts', {});
    const seen = [];
    MODULES.syntax = async (c) => { seen.push(c.tier); return { checks: 1, issues: 0, details: [] }; };
    await runTier('full', ctx);
    await runTier('quick', { ...ctx, tier: 'full' });
    await runTier('platinum', ctx);
    assert.deepEqual(seen, ['full', 'quick', 'quick']);
  });
});

// ── the HN reply drafter ───────────────────────────────────────────────────

describe('HN reply drafter under the daily ceiling', () => {
  const { defaultAnthropicCall } = require('../website/app/lib/hn-reply-assistant/drafter.js');
  let modelCalls;
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'sk-server-key';
    modelCalls = 0;
    global.fetch = async () => {
      modelCalls += 1;
      return {
        ok: true,
        json: async () => ({ usage: { input_tokens: 300, output_tokens: 80 }, content: [{ type: 'text', text: 'thanks' }] }),
      };
    };
  });
  const call = () => defaultAnthropicCall({ systemPrompt: 's', userPrompt: 'u' });

  it('under the ceiling: drafts and books the tokens', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 1 });
    assert.equal((await call()).text, 'thanks');
    assert.equal(modelCalls, 1);
    assert.equal(sql.usageInserts().length, 1);
  });
  it('at the ceiling: no model call, the throw carries the not-checked wording the HN routes surface', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 10 });
    await assert.rejects(call(), new RegExp(NOT_CHECKED_TEXT));
    assert.equal(modelCalls, 0);
    assert.equal(sql.usageInserts().length, 0);
  });
  it('ceiling unset: drafts as today', async () => {
    withLedger({ spentUsd: 9999 });
    assert.equal((await call()).text, 'thanks');
  });
  it('ceiling "0" fails closed', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0';
    withLedger({});
    await assert.rejects(call(), /not checked: daily AI budget is misconfigured/);
    assert.equal(modelCalls, 0);
  });
});

// ── watch auto-fix (/api/watches/tick) ─────────────────────────────────────

describe('watch auto-fix under the daily ceiling', () => {
  const WATCH = {
    id: 7, owner_login: 'cust', target_type: 'repo', target: 'cust/repo', interval_minutes: 60,
    enabled: true, last_checked_at: null, last_status: null, last_issue_count: null, auto_fix_enabled: true,
  };
  const gluecronDouble = new Proxy({ gluecronWebBase: () => 'https://git.example' }, {
    get: (t, k) => (k in t ? t[k] : async () => null),
  });
  let GET; let calls; let fixHeaders;

  beforeEach(() => {
    process.env.CRON_SECRET = 'cron-secret';
    process.env.ANTHROPIC_API_KEY = 'sk-server-key';
    calls = [];
    fixHeaders = null;
    global.fetch = async (url, init) => {
      const u = String(url);
      calls.push(u);
      if (u.endsWith('/api/scan/fix')) fixHeaders = (init && init.headers) || {};
      const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });
      if (u.endsWith('/api/scan/run')) {
        return ok({ totalIssues: 2, checked: 'full', modules: [{ name: 'syntax', status: 'failed', details: ['src/app/a.js:3: Missing semicolon'] }] });
      }
      if (u.includes('api.github.com/repos/')) return ok({ pushed_at: new Date().toISOString() });
      if (u.endsWith('/api/scan/fix')) return ok({ prUrl: 'https://git.example/pr/1', issuesFixed: 1 });
      return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    };
    ({ GET } = loadRoute('website/app/api/watches/tick/route.ts', { '@/app/lib/gluecron-client': gluecronDouble }));
  });
  const tick = () => GET({ headers: { get: (k) => (k.toLowerCase() === 'authorization' ? 'Bearer cron-secret' : null) } });
  // 'auto_fix_pr' is a literal in the INSERT's text, not a bound value.
  const autoFixRows = (sql) => sql.queries
    .filter((q) => /INSERT INTO heal_history/i.test(q.text) && q.text.includes("'auto_fix_pr'"));
  const fixCalls = () => calls.filter((u) => u.endsWith('/api/scan/fix'));

  it('under the ceiling: the scan ran, the fix was requested and its PR recorded', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 1, watches: [WATCH] });
    const res = await tick();
    assert.equal(res.status, 200);
    assert.equal(calls.filter((u) => u.endsWith('/api/scan/run')).length, 1);
    assert.equal(fixCalls().length, 1);
    assert.equal(fixHeaders[guard.AUTOMATIC_CALLER_HEADER], guard.WATCH_AUTO_FIX_CALLER, 'the tick names its fix call as automatic');
    assert.ok(autoFixRows(sql).some((q) => q.values.includes('success')));
  });

  it('at the ceiling: scan still runs, NO fix call, skipped row says not checked with daily_budget_reached', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 10, watches: [WATCH] });
    const res = await tick();
    assert.equal(res.status, 200);
    assert.equal(calls.filter((u) => u.endsWith('/api/scan/run')).length, 1, 'the deterministic scan still ran');
    assert.equal(fixCalls().length, 0, 'no AI fix is requested');
    const rows = autoFixRows(sql);
    assert.equal(rows.length, 1, 'the outcome is recorded, never a silent skip');
    assert.ok(rows[0].text.includes("'skipped'"));
    const details = rows[0].values.find((v) => typeof v === 'string' && v.startsWith('{'));
    assert.equal(JSON.parse(details).reason, 'daily_budget_reached');
    assert.equal(JSON.parse(details).notChecked, NOT_CHECKED_TEXT);
    const watchUpdate = sql.queries.find((q) => /UPDATE watches/i.test(q.text) && /last_status/i.test(q.text));
    assert.ok(watchUpdate, 'the watch is still marked checked');
  });

  it('ceiling unset: no ceiling, the fix is requested as today', async () => {
    const sql = withLedger({ spentUsd: 9999, watches: [WATCH] });
    await tick();
    assert.equal(fixCalls().length, 1);
    assert.ok(autoFixRows(sql).some((q) => q.values.includes('success')));
  });

  it('ceiling "0" fails closed: no fix call, misconfigured recorded', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0';
    const sql = withLedger({ watches: [WATCH] });
    await tick();
    assert.equal(fixCalls().length, 0);
    const details = autoFixRows(sql)[0].values.find((v) => typeof v === 'string' && v.startsWith('{'));
    assert.equal(JSON.parse(details).reason, 'budget_misconfigured');
  });
});

// ── the admin AI health probe ──────────────────────────────────────────────

describe('admin health AI probe under the daily ceiling', () => {
  let GET; let probes;
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-' + 'a1B2c3D4e5'.repeat(8);
    probes = 0;
    mock.method(https, 'request', (opts, cb) => {
      probes += 1;
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.write = () => {};
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify({ usage: { input_tokens: 8, output_tokens: 1 }, content: [] })));
        res.emit('end');
      };
      return req;
    });
    ({ GET } = loadRoute('website/app/api/admin/health/route.ts', {
      '@/app/lib/admin-guard': { requireAdminRoute: () => null },
      '@/app/lib/admin-session': { getAdminConfig: () => ({ ok: true, missing: [] }) },
      '@/app/lib/db': { getDb: () => { throw new Error('no db in this test'); } },
      '@/app/lib/gluecron-client': { gluecronApi: async () => ({}), pingGluecron: async () => ({ ok: false }) },
      '@/app/lib/scan-modules': { MODULES: {}, TIERS: {}, runTier: async () => ({ modules: [], totalIssues: 0 }) },
    }));
  });
  const aiCheck = async () => {
    const body = await (await GET({ headers: { get: () => null } })).json();
    return body.checks.find((c) => c.id === 'ai');
  };

  it('under the ceiling: the one-token probe is sent, reads ok, and is booked', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 1 });
    const c = await aiCheck();
    assert.equal(c.status, 'ok');
    assert.equal(probes, 1);
    assert.equal(sql.usageInserts().length, 1);
  });
  it('at the ceiling: the probe is NOT sent; the check is warn (not checked), never a green tick', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 10 });
    const c = await aiCheck();
    assert.equal(c.status, 'warn');
    assert.match(c.detail, new RegExp(NOT_CHECKED_TEXT));
    assert.equal(probes, 0);
    assert.equal(sql.usageInserts().length, 0);
  });
  it('ceiling unset: probes as today', async () => {
    withLedger({ spentUsd: 9999 });
    assert.equal((await aiCheck()).status, 'ok');
    assert.equal(probes, 1);
  });
  it('ceiling "0" fails closed: not probed', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0';
    withLedger({});
    assert.equal((await aiCheck()).status, 'warn');
    assert.equal(probes, 0);
  });
});
