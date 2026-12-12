'use strict';

/**
 * GT-F.104: the AI CI fixer's runner reports its measured usage back to the
 * ledger, with a per-run credential. Routes run for real; only the database is a double.
 */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { loadRoute } = require('./helpers/route-harness');
const ledger = require('./helpers/schema-ledger');
const spend = require('../src/core/ci-fix-spend');

const SHA = 'd'.repeat(40);
const { CI_FIX_ESTIMATED_INPUT_TOKENS: EST_IN, CI_FIX_ESTIMATED_OUTPUT_TOKENS: EST_OUT } = spend;
const ENV = ['CRON_SECRET', 'DATABASE_URL', 'GATETEST_DAILY_API_BUDGET_USD', 'GATETEST_GITHUB_TOKEN', 'GITHUB_TOKEN'];

let saved; let restoreNeon; const state = { sql: null };
beforeEach(() => {
  ledger.at(1);
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  mock.method(console, 'warn', () => {});
  const realLoad = Module._load;
  Module._load = function load(request, ...rest) {
    if (request === '@neondatabase/serverless') return { neon: () => state.sql };
    return realLoad.call(this, request, ...rest);
  };
  restoreNeon = () => { Module._load = realLoad; };
});
afterEach(() => {
  restoreNeon(); mock.restoreAll(); ledger.reset();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

/** A ledger double that honours ON CONFLICT on source_event_id, like the real table. */
function withLedger() {
  const rows = []; const seen = new Set();
  const sql = (strings, ...values) => {
    const text = (typeof strings === 'string' ? strings : strings.join('?')).replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO usage_events/i.test(text)) {
      const key = values.find((v) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v));
      if (key && seen.has(key)) return Promise.resolve([]);
      if (key) seen.add(key);
      rows.push(values);
      return Promise.resolve([{ id: rows.length }]);
    }
    return Promise.resolve([]);
  };
  sql.query = (text) => sql(String(text));
  sql.rows = rows;
  state.sql = sql;
  process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
  return sql;
}

const req = (body, token) => ({
  headers: { get: (k) => (k.toLowerCase() === 'authorization' && token ? `Bearer ${token}` : null) },
  json: async () => body,
});

describe('reconcile credential: one run, one sha', () => {
  it('a token fits only its own run and sha, and only its own secret', () => {
    const t = spend.reconcileToken('s', 7, SHA);
    assert.ok(spend.tokenMatches(t, spend.reconcileToken('s', 7, SHA)));
    assert.ok(!spend.tokenMatches(t, spend.reconcileToken('s', 8, SHA)), 'another run');
    assert.ok(!spend.tokenMatches(t, spend.reconcileToken('s', 7, 'e'.repeat(40))), 'another commit');
    assert.ok(!spend.tokenMatches(t, spend.reconcileToken('other', 7, SHA)), 'another secret');
  });
});

describe('/api/scan/ci-fix/reconcile with the per-run token', () => {
  let POST;
  beforeEach(() => {
    process.env.CRON_SECRET = 'cron-secret';
    ({ POST } = loadRoute('website/app/api/scan/ci-fix/reconcile/route.ts', {}));
  });
  const over = { runId: 9, headSha: SHA, inputTokens: EST_IN + 5000, outputTokens: EST_OUT };

  it('a run that cost MORE than the estimate: the run token books the shortfall', async () => {
    const sql = withLedger();
    const res = await POST(req(over, spend.reconcileToken('cron-secret', 9, SHA)));
    assert.equal(res.status, 200);
    assert.equal(sql.rows.length, 1);
    assert.ok(sql.rows[0].includes(5000));
  });

  it('a run that cost LESS than the estimate: nothing extra is booked', async () => {
    const sql = withLedger();
    const res = await POST(req({ runId: 9, headSha: SHA, inputTokens: 10, outputTokens: 10 }, spend.reconcileToken('cron-secret', 9, SHA)));
    const body = await res.json();
    assert.equal(body.bookedUsd, 0);
    assert.ok(body.overEstimateUsd > 0);
    assert.equal(sql.rows.length, 0);
  });

  it('a duplicate reconcile books once', async () => {
    const sql = withLedger();
    const token = spend.reconcileToken('cron-secret', 9, SHA);
    assert.equal((await POST(req(over, token))).status, 200);
    assert.equal((await POST(req(over, token))).status, 200);
    assert.equal(sql.rows.length, 1, 'the same run and sha is one ledger row');
  });

  it('wrong tenant: another run\'s token, no token, and a forged token are all refused with nothing written', async () => {
    const sql = withLedger();
    for (const token of [spend.reconcileToken('cron-secret', 10, SHA), '', spend.reconcileToken('guess', 9, SHA)]) {
      assert.equal((await POST(req(over, token))).status, 401);
    }
    assert.equal(sql.rows.length, 0);
  });

  it('a reconcile that never arrives leaves the dispatch worst case booked (the safe side)', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    process.env.GATETEST_GITHUB_TOKEN = 'operator';
    const sql = withLedger();
    const calls = [];
    const realFetch = global.fetch;
    global.fetch = async (url, init) => { calls.push({ url: String(url), init }); return { status: 204, text: async () => '' }; };
    try {
      const { POST: dispatch } = loadRoute('website/app/api/scan/ci-fix/route.ts', {});
      const res = await dispatch(req({ repository: 'o/r', runId: 9, headSha: SHA }, 'cron-secret'));
      assert.equal(res.status, 200);
      const inputs = JSON.parse(calls[0].init.body).inputs;
      assert.equal(inputs.reconcile_token, spend.reconcileToken('cron-secret', 9, SHA), 'the runner is handed its own run token');
      assert.match(inputs.reconcile_url, /^https:\/\/.+\/api\/scan\/ci-fix\/reconcile$/);
      assert.equal(sql.rows.length, 1, 'worst case is on the ledger though no reconcile follows');
    } finally { global.fetch = realFetch; }
  });
});

describe('the runner reports measured usage', () => {
  const base = { url: 'https://example.test/api/scan/ci-fix/reconcile', token: 't', runId: '9', headSha: SHA };
  it('posts the measured tokens with the run token as bearer', async () => {
    let seen;
    const out = await spend.postRunnerUsage({ ...base, usage: { inputTokens: 1234, outputTokens: 56 }, fetchImpl: async (u, i) => { seen = { u, i }; return { ok: true, status: 200 }; } });
    assert.equal(out.status, 'reconciled');
    assert.equal(seen.i.headers.Authorization, 'Bearer t');
    assert.deepEqual(JSON.parse(seen.i.body), { runId: 9, headSha: SHA, inputTokens: 1234, outputTokens: 56 });
  });
  it('a run with no AI call reports zero, not nothing', async () => {
    let body;
    await spend.postRunnerUsage({ ...base, usage: null, fetchImpl: async (u, i) => { body = JSON.parse(i.body); return { ok: true, status: 200 }; } });
    assert.equal(body.inputTokens, 0);
  });
  it('control: refusal, network loss, a plain-http URL and a missing token are not_checked, never reconciled', async () => {
    const usage = { inputTokens: 1, outputTokens: 1 };
    assert.equal((await spend.postRunnerUsage({ ...base, usage, fetchImpl: async () => ({ ok: false, status: 401 }) })).reason, 'reconcile-http-401');
    assert.match((await spend.postRunnerUsage({ ...base, usage, fetchImpl: async () => { throw new Error('down'); } })).reason, /^reconcile-unreachable/);
    assert.equal((await spend.postRunnerUsage({ ...base, url: 'http://x.test/', usage, fetchImpl: async () => ({ ok: true }) })).reason, 'reconcile-url-not-https');
    assert.equal((await spend.postRunnerUsage({ ...base, token: '', usage, fetchImpl: async () => ({ ok: true }) })).status, 'not_checked');
  });
  it('runMetered reports what the run really used and returns the fixer result untouched', async () => {
    const { recordAiUsage } = require('../src/core/ai-gateway');
    let body; const logs = [];
    const env = { CI_FIX_RECONCILE_URL: base.url, CI_FIX_RECONCILE_TOKEN: 't', WORKFLOW_RUN_ID: '9', CI_FIX_HEAD_SHA: SHA };
    const result = await spend.runMetered(async () => { recordAiUsage({ model: 'm', inputTokens: 321, outputTokens: 12 }); return { status: 'gave-up' }; },
      env, (m) => logs.push(m), async (u, i) => { body = JSON.parse(i.body); return { ok: true, status: 200 }; });
    assert.deepEqual(result, { status: 'gave-up' });
    assert.deepEqual([body.inputTokens, body.outputTokens, body.runId], [321, 12, 9], 'the gateway meter feeds the report');
    assert.deepEqual(logs, ['spend reconciled']);
  });
  it('control: with no reconcile URL nothing is posted, and a refused report is logged as not checked', async () => {
    let posts = 0; const logs = [];
    await spend.runMetered(async () => 1, {}, (m) => logs.push(m), async () => { posts += 1; return { ok: true }; });
    assert.equal(posts, 0);
    await spend.runMetered(async () => 1, { CI_FIX_RECONCILE_URL: base.url, CI_FIX_RECONCILE_TOKEN: 't', WORKFLOW_RUN_ID: '9', CI_FIX_HEAD_SHA: SHA },
      (m) => logs.push(m), async () => ({ ok: false, status: 401 }));
    assert.match(logs[0], /spend not checked: reconcile-http-401/);
  });
  it('the fixer entry point goes through runMetered', async () => {
    const { main } = require('../scripts/ai-ci-fixer');
    let body;
    const env = { CI_FIX_RECONCILE_URL: base.url, CI_FIX_RECONCILE_TOKEN: 't', WORKFLOW_RUN_ID: '9', CI_FIX_HEAD_SHA: SHA };
    assert.equal(await main([], { env, fetchImpl: async (u, i) => { body = JSON.parse(i.body); return { ok: true, status: 200 }; } }), 0);
    assert.deepEqual([body.runId, body.headSha, body.inputTokens], [9, SHA, 0], 'a run with no AI call still reports, with zero');
  });
});
