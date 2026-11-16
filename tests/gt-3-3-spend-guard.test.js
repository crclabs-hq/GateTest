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
const ledger = require('./helpers/schema-ledger');

// The stores these flows use ask the migration ledger (ADR-003 stage 3b): the schema is current here.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

const ENV_KEYS = [
  'GATETEST_ADMIN_PASSWORD',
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
  sql.query = (text) => sql(String(text)); // the driver's executor for dynamic text (`.unsafe` only builds a fragment)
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
  process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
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

  it('a failed ledger write is not remembered as booked: the next call for the run books it', async () => {
    let failNext = true;
    const base = makeSql();
    const flaky = (strings, ...values) => {
      const text = (typeof strings === 'string' ? strings : strings.join('?'));
      if (failNext && /^\s*INSERT INTO usage_events/i.test(text.trim())) { failNext = false; return Promise.reject(new Error('db down')); }
      return base(strings, ...values);
    };
    flaky.query = base.query;
    const run = {};
    assert.equal((await guard.bookFixSpend({ sql: flaky, automatic: true, snap, model: 'claude-sonnet-5', run })).recorded, false);
    assert.equal((await guard.bookFixSpend({ sql: flaky, automatic: true, snap, model: 'claude-sonnet-5', run })).recorded, true);
    assert.equal(base.usageInserts().length, 1, 'booked exactly once, on the retry');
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

  const paidCtx = (paid, fn) => guard.withPaidRun(paid, fn);

  it('a verified PAID run at the ceiling still reviews, and books nothing on the server account', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 10 });
    const out = await paidCtx(true, async () => {
      await Promise.resolve(); // the flag survives async boundaries
      return aiReview(ctx);
    });
    assert.equal(modelCalls, 1, 'the customer gets the review they paid for');
    assert.equal(out.skipped, undefined);
    assert.equal(out.tokensIn, 1000, 'usage still rides on the result for the customer\'s own meter');
    assert.equal(sql.usageInserts().length, 0, 'never booked on the server account');
    assert.equal(sql.queries.filter((q) => /FROM usage_events/i.test(q.text)).length, 0, 'the ceiling is not even consulted');
  });

  it('every run that is not verified paid is gated at the ceiling, whatever its tier name or ctx claims (control)', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const claims = [undefined, 'full', 'scan_fix', 'nuclear', 'quick', 'watch', 'playground', 'paid'];
    for (const tier of claims) {
      for (const run of [(f) => f(), (f) => paidCtx(false, f)]) {
        modelCalls = 0;
        const sql = withLedger({ spentUsd: 10 });
        const out = await run(() => aiReview({ ...ctx, tier, paid: true }));
        assert.equal(modelCalls, 0, String(tier));
        assert.match(out.skipped, new RegExp(NOT_CHECKED_TEXT), String(tier));
        assert.equal(sql.usageInserts().length, 0, String(tier));
      }
    }
  });

  it('paid is only what withPaidRun(true) set: a non-boolean truthy value and an inner unpaid run are unpaid', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    withLedger({ spentUsd: 10 });
    assert.equal(guard.isPaidRun(), false);
    assert.equal(await guard.withPaidRun('yes', async () => guard.isPaidRun()), false);
    assert.equal(await guard.withPaidRun(true, async () => guard.isPaidRun()), true);
    assert.equal(await guard.withPaidRun(true, () => guard.withPaidRun(false, async () => guard.isPaidRun())), false);
  });

  it('an unpaid run under the ceiling is still booked (control)', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 1 });
    await aiReview(ctx);
    assert.equal(modelCalls, 1);
    assert.equal(sql.usageInserts().length, 1);
  });

  it('through runTier("full"): unwrapped is gated while the deterministic modules still run; wrapped as paid it reviews', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const { runTier } = loadRoute('website/app/lib/scan-modules/index.ts', {});
    withLedger({ spentUsd: 10 });
    const unpaid = await runTier('full', ctx);
    const ai = unpaid.modules.find((m) => m.name === 'aiReview');
    assert.equal(ai.status, 'skipped');
    assert.match(ai.skipped, new RegExp(NOT_CHECKED_TEXT));
    assert.ok(unpaid.modules.filter((m) => m.name !== 'aiReview' && m.status !== 'skipped').length > 0, 'deterministic modules produced a verdict');
    assert.equal(modelCalls, 0);
    const paid = await paidCtx(true, () => runTier('full', ctx));
    assert.notEqual(paid.modules.find((m) => m.name === 'aiReview').status, 'skipped');
    assert.equal(modelCalls, 1);
  });

  it('the fix workspace baseline (internal re-scan): an automatic fix is gated and booked, a paid customer fix reviews unbooked', async () => {
    const { hydrateFixWorkspace } = require('../website/app/lib/fix-workspace-hydrator.js');
    const { runTier } = loadRoute('website/app/lib/scan-modules/index.ts', {});
    const hydrate = () => hydrateFixWorkspace({
      owner: 'o', repo: 'r', tier: 'full', existingFileContents: ctx.fileContents, existingFindings: null,
      fetchTree: async () => [], readBlob: async () => ({ state: 'absent', content: '', status: 404 }), runTier,
    });
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    // automatic / admin fix (unpaid): gated at the ceiling ...
    let sql = withLedger({ spentUsd: 10 });
    await paidCtx(false, hydrate);
    assert.equal(modelCalls, 0);
    // ... and booked under it.
    sql = withLedger({ spentUsd: 1 });
    await paidCtx(false, hydrate);
    assert.equal(modelCalls, 1);
    assert.equal(sql.usageInserts().length, 1, 'the internal scan\'s review is booked on the server account');
    // paid customer fix: reviews at the ceiling, books nothing.
    modelCalls = 0;
    sql = withLedger({ spentUsd: 10 });
    await paidCtx(true, hydrate);
    assert.equal(modelCalls, 1);
    assert.equal(sql.usageInserts().length, 0);
  });

  const WORKER_PAID_ORDER = /withPaidRun\(paidRun, \(\) => scanForAudience\(\s*job,\s*\(\) => runScan\(repoUrl, scanTier,[^\n]*\n\s*\(\) => runScan\(repoUrl, 'deterministic',/;

  it('negative control: the pin fails when the paid-tier call sits outside withPaidRun, or the second thunk is not deterministic', () => {
    const real = fs.readFileSync(path.join(ROOT, 'website/app/lib/scan-worker.js'), 'utf8');
    assert.match(real, WORKER_PAID_ORDER, 'control: the real source satisfies the pin');
    // Mutation 1: the paid-tier runScan is hoisted out; withPaidRun wraps only the deterministic re-run.
    const outside = real.replace(/run: \(\) => withPaidRun\(paidRun, \(\) => scanForAudience\(/, 'run: () => scanForAudience(');
    assert.notEqual(outside, real, 'the mutation applied');
    assert.doesNotMatch(outside, WORKER_PAID_ORDER);
    // Mutation 2: the public-view re-run is the paid tier (an unmetered second AI call).
    const paidTwice = real.replace("() => runScan(repoUrl, 'deterministic',", '() => runScan(repoUrl, scanTier,');
    assert.notEqual(paidTwice, real, 'the mutation applied');
    assert.doesNotMatch(paidTwice, WORKER_PAID_ORDER);
  });

  it('the paid callers wrap on verified payment only (route pins)', () => {
    const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const run = read('website/app/api/scan/run/route.ts');
    assert.match(run, /result = await scanRepo\(parsedRepo\.host, owner, repo, tier \|\| "quick", !isAdmin, credential\)/);
    assert.match(run, /await withPaidRun\(paid, \(\) => runEngineForTier\(/);
    assert.equal((run.match(/scanRepo\(/g) || []).length, 2, 'one definition, one call');
    assert.match(read('website/app/api/scan/fix/route.ts'), /withPaidRun<NextResponse>\(!isAdmin, \(\) => \(runWithTracker\(/);
    const worker = read('website/app/lib/scan-worker.js');
    assert.match(worker, /paidRun = Boolean\(allowance\.allowed\)/);
    // Order, not just presence: withPaidRun opens first, then scanForAudience, whose FIRST thunk is the paid-tier
    // runScan; the SECOND thunk (the public-view re-run) must be the deterministic tier, which makes no AI call.
    assert.match(worker, WORKER_PAID_ORDER);
    assert.equal((worker.match(/withPaidRun\(/g) || []).length, 1, 'the api-host and other worker paths stay unpaid');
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
      '@/app/lib/admin-guard': { requireAdminRouteAsync: () => null },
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

// ── /api/integrations/ai-generators ────────────────────────────────────────

describe('ai-generators: a forged key gets no scan; entitlement decides paid', () => {
  const FILES = [{ path: 'src/api/a.js', content: 'export const x = 1;\n' }];
  let POST; let scans; let auth; let reviews;

  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'sk-server-key';
    scans = []; reviews = [];
    mock.method(https, 'request', (opts, cb) => {
      const req = new EventEmitter();
      req.setTimeout = () => {}; req.write = () => {};
      req.end = () => {
        const res = new EventEmitter(); res.statusCode = 200; cb(res);
        res.emit('data', Buffer.from(JSON.stringify({ usage: { input_tokens: 500, output_tokens: 50 }, content: [{ type: 'text', text: '[]' }] })));
        res.emit('end');
      };
      return req;
    });
    const { aiReview } = loadRoute('website/app/lib/scan-modules/ai.ts', {});
    ({ POST } = loadRoute('website/app/api/integrations/ai-generators/route.ts', {
      '@/app/lib/api-key': { authenticateApiKey: async (r) => auth(r) },
      '@/app/lib/scan-modules': {
        runTier: async (suite, c) => {
          scans.push({ suite, paid: guard.isPaidRun() });
          reviews.push(await aiReview(c));
          return { modules: [], totalIssues: 0 };
        },
      },
    }));
  });
  const call = (key, suite = 'full') => POST({
    headers: { get: () => null },
    json: async () => ({ apiKey: key, suite, generator: 'v0', files: FILES }),
  });
  const keyOf = (tier) => async () => ({ ok: true, key: { id: 'k1', tier_allowed: tier, active: true } });

  it('a forged key (well-formed, not in the store) is 401 and runs nothing', async () => {
    auth = async () => ({ ok: false, status: 401, error: 'Invalid API key' });
    const res = await call('gt_' + 'a'.repeat(32));
    assert.equal(res.status, 401);
    assert.equal(scans.length, 0, 'no scan');
    assert.equal(reviews.length, 0, 'no model call');
  });

  it('the store being unreachable is 503 and runs nothing, never an accepted key', async () => {
    auth = async () => { throw new Error('db down'); };
    const res = await call('gt_live_' + 'a'.repeat(32));
    assert.equal(res.status, 503);
    assert.equal(scans.length, 0);
  });

  it('a valid PAID key on the full suite is a paid run: reviews at the ceiling, books nothing', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 10 });
    auth = keyOf('full');
    const res = await call('gt_live_' + 'b'.repeat(32), 'full');
    assert.equal(res.status, 200);
    assert.deepEqual(scans, [{ suite: 'full', paid: true }]);
    assert.equal(reviews[0].skipped, undefined);
    assert.equal(sql.usageInserts().length, 0);
  });

  it('a valid FREE key: the quick suite is unpaid, so its review is gated at the ceiling and booked under it (control)', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    withLedger({ spentUsd: 10 });
    auth = keyOf('quick');
    assert.equal((await call('gt_live_' + 'c'.repeat(32), 'quick')).status, 200);
    assert.deepEqual(scans, [{ suite: 'quick', paid: false }]);
    assert.match(reviews[0].skipped, new RegExp(NOT_CHECKED_TEXT));
    const sql = withLedger({ spentUsd: 1 });
    scans = []; reviews = [];
    await call('gt_live_' + 'c'.repeat(32), 'quick');
    assert.equal(reviews[0].skipped, undefined);
    assert.equal(sql.usageInserts().length, 1, 'booked on the server account');
  });

  it('a free key asking for the full suite is 403 (the same rule as /api/v1/scans): no scan', async () => {
    auth = keyOf('quick');
    const res = await call('gt_live_' + 'd'.repeat(32), 'full');
    assert.equal(res.status, 403);
    assert.equal(scans.length, 0);
  });

  it('the admin password and the first-party admin tier are OUR spend: unpaid even on the full suite', async () => {
    process.env.GATETEST_ADMIN_PASSWORD = 'admin-pw-for-test';
    try {
      auth = async () => { throw new Error('the store must not be asked for the admin password'); };
      assert.equal((await call('admin-pw-for-test', 'full')).status, 200);
      auth = keyOf('admin');
      assert.equal((await call('gt_live_' + 'e'.repeat(32), 'full')).status, 200);
      assert.deepEqual(scans.map((x) => x.paid), [false, false]);
    } finally { delete process.env.GATETEST_ADMIN_PASSWORD; }
  });
});

// ── Stripe webhook paid scans and /api/v1/scan ─────────────────────────────

/** An https double that answers the review call; counts the model calls. */
function reviewDouble() {
  const state = { calls: 0 };
  mock.method(https, 'request', (opts, cb) => {
    state.calls += 1;
    const req = new EventEmitter();
    req.setTimeout = () => {}; req.write = () => {};
    req.end = () => {
      const res = new EventEmitter(); res.statusCode = 200; cb(res);
      res.emit('data', Buffer.from(JSON.stringify({ usage: { input_tokens: 400, output_tokens: 40 }, content: [{ type: 'text', text: '[]' }] })));
      res.emit('end');
    };
    return req;
  });
  const { aiReview } = loadRoute('website/app/lib/scan-modules/ai.ts', {});
  const ctx = { owner: 'o', repo: 'r', files: ['src/api/a.js'], fileContents: [{ path: 'src/api/a.js', content: 'export const x = 1;\n' }] };
  return { state, review: () => aiReview(ctx) };
}

describe('Stripe webhook: a verified paid scan reviews at the ceiling, an unpaid one is gated', () => {
  const crypto = require('node:crypto');
  const SECRET = 'whsec_test_secret';
  let POST; let restoreLoad; let jobs; let deferred; let review; let modelState;

  beforeEach(() => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    process.env.ANTHROPIC_API_KEY = 'sk-server-key';
    jobs = []; deferred = [];
    ({ state: modelState, review } = reviewDouble());
    const realLoad = Module._load;
    Module._load = function load(request, ...rest) {
      if (request === 'next/server') return { ...realLoad.call(this, request, ...rest), after: (fn) => deferred.push(fn) };
      if (/lib\/scan-executor$/.test(request)) {
        return {
          runScanJob: async (p) => {
            jobs.push({ tier: p.tier, paid: guard.isPaidRun() });
            const out = await review();
            return { skipped: false, result: { status: 'complete', out } };
          },
        };
      }
      return realLoad.call(this, request, ...rest);
    };
    restoreLoad = () => { Module._load = realLoad; };
    ({ POST } = loadRoute('website/app/api/stripe-webhook/route.ts', {}));
  });
  afterEach(() => { restoreLoad(); delete process.env.STRIPE_WEBHOOK_SECRET; });

  const signed = (event) => {
    const body = JSON.stringify(event);
    const t = String(Math.floor(Date.now() / 1000));
    const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');
    return { text: async () => body, headers: { get: (k) => (k.toLowerCase() === 'stripe-signature' ? `t=${t},v1=${v1}` : null) } };
  };
  const completed = (extra = {}) => ({
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_test_1', payment_intent: 'pi_1', payment_status: 'paid', metadata: { tier: 'full', repo_url: 'https://github.com/o/r' }, customer_email: 'a@b.co', ...extra } },
  });
  const drain = async () => { for (const fn of deferred) await fn(); };

  it('a paid session at the ceiling: the job runs as paid, the review runs, nothing is booked', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = withLedger({ spentUsd: 10 });
    assert.equal((await POST(signed(completed()))).status, 200);
    await drain();
    assert.deepEqual(jobs, [{ tier: 'full', paid: true }]);
    assert.equal(modelState.calls, 1, 'the paying customer gets the review');
    assert.equal(sql.usageInserts().length, 0, 'never booked on the server account');
  });

  it('a session that does not say it is paid starts no job at all, at the ceiling or under it (it used to run as an unpaid, ceiling-gated scan)', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const atCeiling = withLedger({ spentUsd: 10 });
    assert.equal((await POST(signed(completed({ payment_status: 'unpaid' })))).status, 200);
    await drain();
    assert.deepEqual(jobs, [], 'no scan job for an unpaid session: the scan starts on async_payment_succeeded');
    assert.equal(modelState.calls, 0);
    assert.equal(atCeiling.usageInserts().length, 0);
    const underCeiling = withLedger({ spentUsd: 1 });
    jobs = []; deferred.length = 0;
    assert.equal((await POST(signed(completed({ payment_status: 'unpaid' })))).status, 200);
    await drain();
    assert.deepEqual(jobs, [], 'still none under the ceiling');
    assert.equal(modelState.calls, 0, 'no review is bought for a session nobody paid');
    assert.equal(underCeiling.usageInserts().length, 0, 'nothing is booked on the server account');
  });

  it('a forged (unsigned) event runs nothing, so it can never be paid', async () => {
    const res = await POST({ text: async () => JSON.stringify(completed()), headers: { get: () => 'v1=deadbeef' } });
    assert.equal(res.status, 401);
    assert.equal(deferred.length, 0);
  });
});

describe('/api/v1/scan: paid only when the key is entitled to full or all', () => {
  let POST; let runs; let key; let review; let modelState;
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'sk-server-key';
    runs = [];
    ({ state: modelState, review } = reviewDouble());
    const scan = async () => {
      runs.push({ paid: guard.isPaidRun() });
      const out = await review();
      return { status: 'complete', modules: [], totalIssues: 0, duration: 1, out };
    };
    ({ POST } = loadRoute('website/app/api/v1/scan/route.ts', {
      '@/app/lib/api-key': {
        authenticateApiKey: async () => ({ ok: true, key }),
        checkRateLimit: async () => null,
        findIdempotentCall: async () => null,
        recordApiCall: async () => {},
      },
      '@/app/lib/scan-executor': { runScan: scan, runScanDirect: scan },
      '@/app/lib/slack-notifier': { notifyScanComplete: async () => {} },
    }));
  });
  const call = (tier) => POST({
    headers: { get: () => null },
    json: async () => ({ repo_url: 'https://github.com/o/r', tier }),
  });
  const keyOf = (tier_allowed) => { key = { id: 'k', name: 'n', key_prefix: 'gt_live_ab', tier_allowed, active: true }; };

  it('a full or all key on tier=full is paid: reviews at the ceiling, books nothing', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    for (const t of ['full', 'all']) {
      runs = []; modelState.calls = 0;
      keyOf(t);
      const sql = withLedger({ spentUsd: 10 });
      assert.equal((await call('full')).status, 200);
      assert.deepEqual(runs, [{ paid: true }], t);
      assert.equal(modelState.calls, 1, t);
      assert.equal(sql.usageInserts().length, 0, t);
    }
  });

  it('a quick key and the first-party admin tier are unpaid even asking for full: gated, nothing run for a quick key asking full (control)', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    withLedger({ spentUsd: 10 });
    keyOf('quick');
    assert.equal((await call('full')).status, 403, 'a free key is refused full outright');
    assert.equal(runs.length, 0);
    keyOf('admin');
    assert.equal((await call('full')).status, 200);
    assert.deepEqual(runs, [{ paid: false }]);
    assert.equal(modelState.calls, 0, 'our own spend is gated at the ceiling');
    runs = [];
    keyOf('full');
    await call('quick');
    assert.deepEqual(runs, [{ paid: false }], 'a quick-tier request is unpaid even on a paid key');
  });
});
