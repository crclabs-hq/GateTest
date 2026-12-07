'use strict';

/**
 * GT-F.123 — Atomic pre-call AI spend reservation, settlement, and release.
 *
 * Proves:
 *   1. N=6 parallel calls against a ceiling fitting N-1 (5) -> strictly 5 proceed,
 *      1 blocked (plus negative control showing non-atomic checkServerSpend leaks all 6).
 *   2. Settle with lower actualCostUsd refunds unused headroom immediately.
 *   3. Handler throw or explicit release returns headroom (zero budget leak).
 *   4. Unreadable ledger / misconfigured ceiling fails closed with notChecked: true.
 *   5. BYOK is a zero-DB no-op; unset ceiling allows AND still meters usage.
 *   6. Real production callers (aiReview, hn-reply drafter, forensic second-opinion)
 *      serialize concurrently under the ceiling and release on failure.
 */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const guard = require('../website/app/lib/server-spend-guard');
const { usdFor } = require('../src/core/budget-tracker');
const { CHEAP_MODEL } = require('../website/app/lib/engine-models');
const { defaultAnthropicCall } = require('../website/app/lib/hn-reply-assistant/drafter');
const { requestGuardedSecondOpinion } = require('../website/app/lib/forensic-repo-report');
const { loadRoute } = require('./helpers/route-harness');
const schemaLedger = require('./helpers/schema-ledger');

const T0 = new Date('2026-12-07T03:00:00Z');
const ENV_KEYS = ['GATETEST_DAILY_API_BUDGET_USD', 'DATABASE_URL', 'ANTHROPIC_API_KEY'];

function makeLedgerSql() {
  const rows = [];
  const queries = [];
  const sql = (strings, ...values) => {
    const text = (typeof strings === 'string' ? strings : strings.join('?')).replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    if (/^INSERT INTO usage_events/i.test(text)) {
      rows.push({
        day: T0.toISOString().slice(0, 10), surface: 'api', key_owner: 'gatetest',
        events: 1, modules_run: 0, findings_total: 0, findings_blocking: 0,
        ai_calls: 1, tokens_in: 0, tokens_out: 0, usd_estimated: Number(values[11]) || 0,
      });
      return Promise.resolve([{ id: rows.length }]);
    }
    if (/^SELECT/i.test(text) && /FROM usage_events/i.test(text)) return Promise.resolve([...rows]);
    return Promise.resolve([]);
  };
  sql.rows = rows;
  sql.queries = queries;
  return sql;
}

const neonState = { sql: null };
function hookNeon() {
  const realLoad = Module._load;
  Module._load = function load(request, ...rest) {
    if (request === '@neondatabase/serverless') return { neon: () => neonState.sql };
    return realLoad.call(this, request, ...rest);
  };
  return () => { Module._load = realLoad; };
}

let savedEnv; let restoreNeon; let realFetch; let warnMock;
beforeEach(() => {
  schemaLedger.at(1);
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  realFetch = global.fetch;
  warnMock = mock.method(console, 'warn', () => {});
  neonState.sql = makeLedgerSql();
  restoreNeon = hookNeon();
});

afterEach(() => {
  schemaLedger.reset();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
  global.fetch = realFetch;
  if (restoreNeon) { restoreNeon(); restoreNeon = null; }
  warnMock.mock.restore();
  mock.restoreAll();
});

describe('[GT-F.123] Atomic server spend reservation primitives', () => {
  it('CONCURRENCY PROOF + CONTROL PAIR: N=6 parallel calls vs ceiling fitting N-1 (5) -> strictly 5 proceed, 1 blocked', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '5';
    const sql = makeLedgerSql();
    const N = 6;
    let inFlightRan = 0;

    // Negative control: non-atomic checkServerSpend admits all N=6 simultaneously.
    const naive = await Promise.all(Array.from({ length: N }, () => guard.checkServerSpend({ sql, now: T0 })));
    assert.equal(naive.filter((r) => r.allowed).length, N, 'control: naive checkServerSpend races and allows all N');

    // Atomic reservation: strictly N-1 (5) proceed and settle; 1 is blocked before handler runs.
    const outcomes = await Promise.all(
      Array.from({ length: N }, (_, idx) => guard.withServerSpendReservation(
        {
          sql, feature: '/api/scan/guidance', model: CHEAP_MODEL, estimatedCostUsd: 1, now: T0,
          extractUsage: () => ({ actualCostUsd: 1 }),
        },
        async () => {
          inFlightRan += 1;
          await new Promise((r) => setTimeout(r, 15));
          return { idx };
        },
      )),
    );

    const allowed = outcomes.filter((o) => o.allowed);
    const blocked = outcomes.filter((o) => !o.allowed);
    assert.equal(allowed.length, N - 1, 'strictly N-1 calls proceed');
    assert.equal(inFlightRan, N - 1, 'blocked call never entered handler');
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].reservation.reason, 'daily-budget-reached');
    assert.equal(blocked[0].reservation.notChecked, true);
    assert.equal(sql.rows.length, N - 1);
  });

  it('SETTLE & REFUND DELTA: reserve $0.10, settle $0.03 -> $0.07 headroom immediately available', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0.10';
    const sql = makeLedgerSql();
    const res = await guard.reserveServerSpend({ sql, feature: '/api/chat', estimatedCostUsd: 0.10, now: T0 });
    assert.equal(res.allowed, true);
    assert.equal(res.reserved, true);
    assert.equal(res.notChecked, false);

    // While $0.10 is reserved, even $0.01 is blocked.
    const whileHeld = await guard.reserveServerSpend({ sql, feature: '/api/chat', estimatedCostUsd: 0.01, now: T0 });
    assert.equal(whileHeld.allowed, false);
    assert.equal(whileHeld.reason, 'daily-budget-reached');

    // Settle at $0.03 -> $0.07 returned to headroom.
    const settled = await guard.settleServerSpend(res, { sql, feature: '/api/chat', actualCostUsd: 0.03, now: T0 });
    assert.equal(settled.settled, true);
    assert.equal(settled.releasedHeadroomMicros, 70_000);

    const tooMuch = await guard.reserveServerSpend({ sql, feature: '/api/chat', estimatedCostUsd: 0.08, now: T0 });
    assert.equal(tooMuch.allowed, false);
    const exactFit = await guard.reserveServerSpend({ sql, feature: '/api/chat', estimatedCostUsd: 0.07, now: T0 });
    assert.equal(exactFit.allowed, true);
  });

  it('RELEASE ON FAILURE: handler throw or explicit release does not leak headroom', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0.10';
    const sql = makeLedgerSql();

    await assert.rejects(
      guard.withServerSpendReservation(
        { sql, feature: '/api/chat', estimatedCostUsd: 0.10, now: T0 },
        async () => { throw new Error('upstream 529'); },
      ),
      /upstream 529/,
    );
    assert.equal(sql.rows.length, 0);

    // Explicit release via extractUsage (for callers returning error objects without throwing).
    const softFail = await guard.withServerSpendReservation(
      { sql, feature: '/api/chat', estimatedCostUsd: 0.10, now: T0, extractUsage: () => ({ release: true, reason: 'http-500' }) },
      async () => ({ status: 500 }),
    );
    assert.equal(softFail.allowed, true);
    assert.equal(softFail.released, true);

    // Full $0.10 is still available for the next call.
    const retry = await guard.withServerSpendReservation(
      { sql, feature: '/api/chat', estimatedCostUsd: 0.10, now: T0, extractUsage: () => ({ actualCostUsd: 0.05 }) },
      async () => ({ ok: true }),
    );
    assert.equal(retry.allowed, true);
    assert.equal(retry.settlement.settled, true);
    assert.equal(retry.settlement.actualMicros, 50_000);
  });

  it('FAIL-CLOSED: throwing or missing ledger returns allowed: false, notChecked: true, reason: ledger-unavailable', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const throwingSql = () => Promise.reject(new Error('ECONNREFUSED'));
    let called = false;
    const out = await guard.withServerSpendReservation(
      { sql: throwingSql, feature: '/api/chat', estimatedCostUsd: 0.10, now: T0 },
      async () => { called = true; return 'never'; },
    );
    assert.equal(called, false);
    assert.equal(out.allowed, false);
    assert.equal(out.reservation.reason, 'ledger-unavailable');
    assert.equal(out.reservation.notChecked, true);

    const noDb = await guard.reserveServerSpend({ feature: '/api/chat', estimatedCostUsd: 0.10, now: T0 });
    assert.equal(noDb.allowed, false);
    assert.equal(noDb.reason, 'ledger-unavailable');
    assert.equal(noDb.notChecked, true);

    process.env.GATETEST_DAILY_API_BUDGET_USD = '0';
    const badCfg = await guard.reserveServerSpend({ sql: makeLedgerSql(), feature: '/api/chat', estimatedCostUsd: 0.10, now: T0 });
    assert.equal(badCfg.allowed, false);
    assert.equal(badCfg.reason, 'misconfigured');
    assert.equal(badCfg.notChecked, true);
  });

  it('CONTROL PAIR: BYOK is a zero-DB no-op; unset ceiling allows AND still records usage', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0.01';
    const byokSql = makeLedgerSql();
    const byok = await guard.withServerSpendReservation(
      { sql: byokSql, feature: '/api/chat', estimatedCostUsd: 99, isCustomerKey: true, now: T0, extractUsage: () => ({ actualCostUsd: 5 }) },
      async () => 'byok-ok',
    );
    assert.equal(byok.allowed, true);
    assert.equal(byok.result, 'byok-ok');
    assert.equal(byok.reservation.reason, 'byok');
    assert.equal(byokSql.queries.length, 0, 'BYOK never touches DB');

    delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    const uncfgSql = makeLedgerSql();
    const uncfg = await guard.withServerSpendReservation(
      { sql: uncfgSql, feature: '/api/chat', model: CHEAP_MODEL, estimatedCostUsd: 1, now: T0, extractUsage: () => ({ inputTokens: 1000, outputTokens: 200 }) },
      async () => 'uncfg-ok',
    );
    assert.equal(uncfg.allowed, true);
    assert.equal(uncfg.reservation.reason, 'not-configured');
    assert.equal(uncfg.settlement.recorded, true, 'unset ceiling still records spend in usage_events');
    assert.equal(uncfgSql.rows.length, 1);
  });
});

describe('[GT-F.123] Real production callers serialize concurrently under daily ceiling', () => {
  it('HN reply drafter: 4 parallel calls against ceiling fitting 3 -> strictly 3 hit Anthropic; 500 releases headroom', async () => {
    const perCallEst = usdFor(CHEAP_MODEL, Math.ceil(2 / 4), 800);
    process.env.GATETEST_DAILY_API_BUDGET_USD = (perCallEst * 3.5).toFixed(6);
    process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
    process.env.ANTHROPIC_API_KEY = 'sk-server-key';
    neonState.sql = makeLedgerSql();

    let modelCalls = 0;
    global.fetch = async () => {
      modelCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, json: async () => ({ usage: { input_tokens: 10, output_tokens: 800 }, content: [{ type: 'text', text: 'ok' }] }) };
    };

    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => defaultAnthropicCall({ systemPrompt: 's', userPrompt: 'u' })),
    );
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].reason.message, /not checked: daily AI budget reached/);
    assert.equal(modelCalls, 3);
    assert.equal(neonState.sql.rows.length, 3);

    // Failed Anthropic response (HTTP 500) releases reservation so retry succeeds.
    neonState.sql = makeLedgerSql();
    process.env.GATETEST_DAILY_API_BUDGET_USD = (perCallEst * 1.2).toFixed(6);
    let attempt = 0;
    global.fetch = async () => {
      attempt += 1;
      if (attempt === 1) return { ok: false, status: 500, text: async () => 'err' };
      return { ok: true, json: async () => ({ usage: { input_tokens: 10, output_tokens: 20 }, content: [{ type: 'text', text: 'recovered' }] }) };
    };
    await assert.rejects(defaultAnthropicCall({ systemPrompt: 's', userPrompt: 'u' }), /Anthropic API 500/);
    const recovered = await defaultAnthropicCall({ systemPrompt: 's', userPrompt: 'u' });
    assert.equal(recovered.text, 'recovered');
  });

  it('forensic second-opinion: 4 parallel calls against ceiling fitting 3 -> strictly 3 run, single ledger row each', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0.35';
    const sql = makeLedgerSql();
    let modelCalls = 0;
    const callOne = (idx) => requestGuardedSecondOpinion({
      sql, finding: { id: `f-${idx}`, detail: 'sql injection in handler' },
      prompt: 'verify finding', provider: 'anthropic', model: CHEAP_MODEL,
      estimatedCents: 10, maxEstimatedCents: 25, allowedProviders: ['anthropic'],
      callModelFn: async () => {
        modelCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { text: 'confirmed', tokensIn: 100, tokensOut: 50, actualCents: 10 };
      },
    });
    const outcomes = await Promise.all([0, 1, 2, 3].map(callOne));
    assert.equal(outcomes.filter((o) => o.ok).length, 3);
    const blocked = outcomes.filter((o) => !o.ok);
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].reason, 'budget_exhausted');
    assert.equal(modelCalls, 3);
    assert.equal(sql.rows.length, 3, 'settled once per call without double-recording');
  });

  it('hosted aiReview: 4 parallel calls against ceiling fitting 3 -> strictly 3 call Anthropic, 1 honestly skipped', async () => {
    const ctx = { owner: 'o', repo: 'r', files: ['src/a.js'], fileContents: [{ path: 'src/a.js', content: 'export const x = 1;\n' }] };
    const { buildAiReviewPrompt } = require('../website/app/lib/fix-path-screening');
    const perCallEst = usdFor(CHEAP_MODEL, Math.max(1, Math.ceil(buildAiReviewPrompt(ctx.fileContents).length / 4)), 4096);
    process.env.GATETEST_DAILY_API_BUDGET_USD = (perCallEst * 3.5).toFixed(6);
    process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
    process.env.ANTHROPIC_API_KEY = 'sk-server-key';
    neonState.sql = makeLedgerSql();

    let modelCalls = 0;
    mock.method(https, 'request', (_opts, cb) => {
      modelCalls += 1;
      const req = new EventEmitter();
      req.setTimeout = () => {}; req.write = () => {};
      req.end = () => {
        setTimeout(() => {
          const res = new EventEmitter();
          res.statusCode = 200;
          cb(res);
          res.emit('data', Buffer.from(JSON.stringify({ usage: { input_tokens: 500, output_tokens: 100 }, content: [{ type: 'text', text: '[]' }] })));
          res.emit('end');
        }, 15);
      };
      return req;
    });
    const { aiReview } = loadRoute('website/app/lib/scan-modules/ai.ts', {});
    const outcomes = await Promise.all([0, 1, 2, 3].map(() => aiReview(ctx)));
    assert.equal(outcomes.filter((o) => !o.skipped).length, 3);
    const skipped = outcomes.filter((o) => o.skipped);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0].skipped, /not checked: daily AI budget reached/);
    assert.equal(modelCalls, 3);
    assert.equal(neonState.sql.rows.length, 3);
  });
});
