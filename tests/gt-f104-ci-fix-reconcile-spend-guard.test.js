'use strict';

/**
 * GT-F.104: the AI CI fixer's runner spend is reconciled against the dispatch
 * estimate through the one server spend guard. The route is transpiled and run
 * for real; only the database is a double.
 */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { loadRoute } = require('./helpers/route-harness');
const ledger = require('./helpers/schema-ledger');

beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

const state = { sql: null };
let restoreNeon; let savedEnv;
beforeEach(() => {
  savedEnv = { CRON_SECRET: process.env.CRON_SECRET, DATABASE_URL: process.env.DATABASE_URL };
  mock.method(console, 'warn', () => {});
  const realLoad = Module._load;
  Module._load = function load(request, ...rest) {
    if (request === '@neondatabase/serverless') return { neon: () => state.sql };
    return realLoad.call(this, request, ...rest);
  };
  restoreNeon = () => { Module._load = realLoad; };
});
afterEach(() => {
  restoreNeon();
  mock.restoreAll();
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

function withLedger() {
  const queries = [];
  const sql = (strings, ...values) => {
    const text = (typeof strings === 'string' ? strings : strings.join('?')).replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    if (/^INSERT INTO usage_events/i.test(text)) return Promise.resolve([{ id: queries.length }]);
    return Promise.resolve([]);
  };
  sql.query = (text) => sql(String(text));
  sql.usageInserts = () => queries.filter((q) => /^INSERT INTO usage_events/i.test(q.text));
  state.sql = sql;
  process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
  return sql;
}

// ── GT-F.104: the AI CI fixer's runner spend, reconciled against the estimate ─

describe('/api/scan/ci-fix/reconcile: runner spend settles against the dispatch estimate', () => {
  const SHA = 'c'.repeat(40);
  const { CI_FIX_ESTIMATED_INPUT_TOKENS: EST_IN, CI_FIX_ESTIMATED_OUTPUT_TOKENS: EST_OUT } =
    require('../website/app/api/scan/ci-fix/spend-estimate');
  const req = (body, token = 'cron-secret') => ({
    headers: { get: (k) => (k.toLowerCase() === 'authorization' ? `Bearer ${token}` : null) },
    json: async () => body,
  });
  let POST;
  beforeEach(() => {
    process.env.CRON_SECRET = 'cron-secret';
    ({ POST } = loadRoute('website/app/api/scan/ci-fix/reconcile/route.ts', {}));
  });

  it('actual above the estimate: the shortfall is booked as one ledger row', async () => {
    const sql = withLedger();
    const res = await POST(req({ runId: 9, headSha: SHA, inputTokens: EST_IN + 5000, outputTokens: EST_OUT + 100 }));
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.status, 'reconciled');
    assert.ok(body.bookedUsd > 0);
    const rows = sql.usageInserts();
    assert.equal(rows.length, 1);
    assert.ok(rows[0].values.includes('/api/scan/ci-fix'));
    assert.ok(rows[0].values.includes(5000), 'only the input shortfall is booked, not the whole run');
  });

  it('control: actual at or below the estimate books nothing and reports the over-estimate', async () => {
    const sql = withLedger();
    const res = await POST(req({ runId: 9, headSha: SHA, inputTokens: 100, outputTokens: 50 }));
    const body = await res.json();
    assert.equal(body.status, 'reconciled');
    assert.equal(body.bookedUsd, 0);
    assert.ok(body.overEstimateUsd > 0);
    assert.equal(sql.usageInserts().length, 0);
  });

  it('at the ceiling the shortfall is still booked: the spend already happened (decision, not a gap)', async () => {
    const sql = withLedger();
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0.0001';
    try {
      const res = await POST(req({ runId: 9, headSha: SHA, inputTokens: EST_IN + 5000, outputTokens: EST_OUT }));
      const body = await res.json();
      assert.equal(body.status, 'reconciled');
      assert.equal(sql.usageInserts().length, 1, 'real spend is never hidden from the ledger');
    } finally { delete process.env.GATETEST_DAILY_API_BUDGET_USD; }
  });

  it('missing usage is not_checked, never reconciled, and writes nothing', async () => {
    const sql = withLedger();
    const res = await POST(req({ runId: 9, headSha: SHA }));
    const body = await res.json();
    assert.equal(res.status, 422);
    assert.equal(body.status, 'not_checked');
    assert.equal(body.reason, 'actual-usage-missing');
    assert.equal(sql.usageInserts().length, 0);
  });

  it('a wrong bearer is refused before anything is written', async () => {
    const sql = withLedger();
    const res = await POST(req({ runId: 9, headSha: SHA, inputTokens: EST_IN + 1, outputTokens: 0 }, 'nope'));
    assert.equal(res.status, 401);
    assert.equal(sql.usageInserts().length, 0);
  });
});
