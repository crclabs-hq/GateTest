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
 *   5. BYOK is a zero-DB no-op; an unset ceiling is refused (D-C).
 *   6. Real production callers (aiReview, hn-reply drafter, forensic second-opinion)
 *      serialize concurrently under the ceiling and release on failure.
 */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
// Pre-load guarded-fetch before mocking globalThis.fetch so NATIVE_FETCH captures real fetch.
require('../src/core/guarded-fetch');

const guard = require('../website/app/lib/server-spend-guard');
const { usdFor } = require('../src/core/budget-tracker');
const { CHEAP_MODEL } = require('../website/app/lib/engine-models');
const { defaultAnthropicCall } = require('../website/app/lib/hn-reply-assistant/drafter');
const { requestGuardedSecondOpinion } = require('../website/app/lib/forensic-repo-report');
const { loadRoute } = require('./helpers/route-harness');
const schemaLedger = require('./helpers/schema-ledger');

const T0 = new Date('2026-12-07T03:00:00Z');
const ENV_KEYS = ['GATETEST_DAILY_API_BUDGET_USD', 'DATABASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'];

function makeGate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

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
    const gate = makeGate();
    const pending = Array.from({ length: N }, (_, idx) => guard.withServerSpendReservation(
      {
        sql, feature: '/api/scan/guidance', model: CHEAP_MODEL, estimatedCostUsd: 1, now: T0,
        extractUsage: () => ({ actualCostUsd: 1 }),
      },
      async () => {
        inFlightRan += 1;
        if (inFlightRan > N - 1) gate.release();
        await gate.promise;
        return { idx };
      },
    ));
    await Promise.race(pending);
    gate.release();
    const outcomes = await Promise.all(pending);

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

  it('CONTROL PAIR: BYOK & paid-run bypass under unset AND "0" ceiling without booking to server:gatetest', async () => {
    for (const cfg of [undefined, '0']) {
      if (cfg === undefined) delete process.env.GATETEST_DAILY_API_BUDGET_USD;
      else process.env.GATETEST_DAILY_API_BUDGET_USD = cfg;
      const byokSql = makeLedgerSql();
      const byokRes = await guard.reserveServerSpend({ sql: byokSql, feature: '/api/chat', estimatedCostUsd: 99, isCustomerKey: true, now: T0 });
      assert.equal(byokRes.allowed, true);
      assert.equal(byokRes.reason, 'byok');
      const byokSettle = await guard.settleServerSpend(byokRes, { sql: byokSql, feature: '/api/chat', model: CHEAP_MODEL, inputTokens: 1000, outputTokens: 200, now: T0 });
      assert.equal(byokSettle.recorded, false);
      assert.equal(byokSettle.reason, 'byok');
      assert.equal(byokSql.queries.length, 0, 'BYOK never touches DB');

      const paidSql = makeLedgerSql();
      const paidRes = await guard.withPaidRun(true, () => guard.reserveServerSpend({ sql: paidSql, feature: '/api/chat', estimatedCostUsd: 99, now: T0 }));
      assert.equal(paidRes.allowed, true);
      assert.equal(paidRes.reason, 'paid-run');
      const paidSettle = await guard.withPaidRun(true, () => guard.settleServerSpend(paidRes, { sql: paidSql, feature: '/api/chat', model: CHEAP_MODEL, inputTokens: 1000, outputTokens: 200, now: T0 }));
      assert.equal(paidSettle.recorded, false);
      assert.equal(paidSettle.reason, 'paid-run');
      assert.equal(paidSql.queries.length, 0, 'paid run never touches DB');
    }

    // Negative controls: unpaid server key fails closed on "0" and is refused on an unset ceiling (D-C).
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0';
    const unpaidBad = await guard.reserveServerSpend({ sql: makeLedgerSql(), feature: '/api/chat', estimatedCostUsd: 1, now: T0 });
    assert.equal(unpaidBad.allowed, false);
    assert.equal(unpaidBad.reason, 'misconfigured');

    delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    const uncfgSql = makeLedgerSql();
    const uncfg = await guard.withServerSpendReservation(
      { sql: uncfgSql, feature: '/api/chat', model: CHEAP_MODEL, estimatedCostUsd: 1, now: T0, extractUsage: () => ({ inputTokens: 1000, outputTokens: 200 }) },
      async () => 'uncfg-ok',
    );
    assert.equal(uncfg.allowed, false, 'D-C: an unset ceiling is not checked, never unlimited');
    assert.equal(uncfg.reservation.reason, 'ceiling-unset');
    assert.equal(uncfgSql.rows.length, 0);
    assert.equal(uncfg.settlement, null, 'a refused run settles nothing');
    assert.equal(uncfg.result, null, 'a refused run never executes the callback');

    // Positive control: with the ceiling set the same call runs, settles, and books one row.
    process.env.GATETEST_DAILY_API_BUDGET_USD = '1';
    const cfgSql = makeLedgerSql();
    const cfg = await guard.withServerSpendReservation(
      { sql: cfgSql, feature: '/api/chat', model: CHEAP_MODEL, estimatedCostUsd: 0.1, now: T0, extractUsage: () => ({ inputTokens: 1000, outputTokens: 200 }) },
      async () => 'cfg-ok',
    );
    assert.equal(cfg.allowed, true);
    assert.equal(cfg.result, 'cfg-ok');
    assert.equal(cfg.settlement.recorded !== false, true, 'ceiling set: the run is settled and recorded');
    assert.equal(cfgSql.rows.length, 1);
  });

  it('ACTUAL COST PARSING & MEMORY SETTLE RETRY: null/""/false never coerce to $0; failed settle preserves reservation', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '1';
    const expectedTokenUsd = Number(usdFor(CHEAP_MODEL, 1000, 200).toFixed(6));
    assert.ok(expectedTokenUsd > 0);
    for (const bad of [{ actualUsd: null }, { actualCostUsd: '' }, { actualCostUsd: false }]) {
      const sql = makeLedgerSql();
      const res = await guard.reserveServerSpend({ sql, feature: '/api/chat', estimatedCostUsd: 0.1, now: T0 });
      const settled = await guard.settleServerSpend(res, { sql, feature: '/api/chat', model: CHEAP_MODEL, inputTokens: 1000, outputTokens: 200, ...bad, now: T0 });
      assert.equal(settled.settled, true);
      assert.equal(settled.usdEstimated, expectedTokenUsd);
    }
    const sqlFallback = makeLedgerSql();
    const resFb = await guard.reserveServerSpend({ sql: sqlFallback, feature: '/api/chat', estimatedCostUsd: 0.1, now: T0 });
    const fbSettled = await guard.settleServerSpend(resFb, { sql: sqlFallback, feature: '/api/chat', actualUsd: null, actualCostUsd: 0.04, now: T0 });
    assert.equal(fbSettled.actualMicros, 40_000);
    const resZero = await guard.reserveServerSpend({ sql: sqlFallback, feature: '/api/chat', estimatedCostUsd: 0.1, now: T0 });
    const zeroSettled = await guard.settleServerSpend(resZero, { sql: sqlFallback, feature: '/api/chat', actualUsd: 0, now: T0 });
    assert.equal(zeroSettled.actualMicros, 0);

    // Memory-mode settleSpend failure keeps reservation active until a retry succeeds.
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0.10';
    let failInsert = true;
    const baseSql = makeLedgerSql();
    const flakySql = (strings, ...values) => {
      const text = (typeof strings === 'string' ? strings : strings.join('?')).trim();
      if (/^INSERT INTO usage_events/i.test(text) && failInsert) return Promise.reject(new Error('transient write fail'));
      return baseSql(strings, ...values);
    };
    const held = await guard.reserveServerSpend({ sql: flakySql, feature: '/api/chat', estimatedCostUsd: 0.10, now: T0 });
    assert.equal(held.reserved, true);
    const failedSettle = await guard.settleServerSpend(held, { sql: flakySql, feature: '/api/chat', actualCostUsd: 0.05, now: T0 });
    assert.equal(failedSettle.settled, false);
    assert.equal(failedSettle.reason, 'write-failed');
    const blockedWhileHeld = await guard.reserveServerSpend({ sql: flakySql, feature: '/api/chat', estimatedCostUsd: 0.05, now: T0 });
    assert.equal(blockedWhileHeld.allowed, false, 'failed settle must not release active reservation');
    failInsert = false;
    const retrySettle = await guard.settleServerSpend(held, { sql: flakySql, feature: '/api/chat', actualCostUsd: 0.05, now: T0 });
    assert.equal(retrySettle.settled, true);
    assert.equal(retrySettle.actualMicros, 50_000);
  });
});

describe('[GT-F.123] Real production callers serialize concurrently under daily ceiling', () => {
  it('HN reply drafter: 4 parallel calls against ceiling fitting 3 -> strictly 3 hit Anthropic; 500 releases headroom', async () => {
    const perCallEst = usdFor(CHEAP_MODEL, Math.ceil(2 / 4), 800);
    process.env.GATETEST_DAILY_API_BUDGET_USD = (perCallEst * 3.5).toFixed(6);
    process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
    process.env.ANTHROPIC_API_KEY = 'sk-server-key';
    process.env.ANTHROPIC_BASE_URL = 'https://93.184.216.34';
    neonState.sql = makeLedgerSql();

    let modelCalls = 0;
    const gate = makeGate();
    global.fetch = async () => {
      modelCalls += 1;
      if (modelCalls > 3) gate.release();
      await gate.promise;
      return { ok: true, json: async () => ({ usage: { input_tokens: 10, output_tokens: 800 }, content: [{ type: 'text', text: 'ok' }] }) };
    };

    const pending = Array.from({ length: 4 }, () => defaultAnthropicCall({ systemPrompt: 's', userPrompt: 'u' }));
    await Promise.race(pending.map((p) => p.catch(() => null)));
    gate.release();
    const results = await Promise.allSettled(pending);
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
    const gate = makeGate();
    const callOne = (idx) => requestGuardedSecondOpinion({
      sql, finding: { id: `f-${idx}`, detail: 'sql injection in handler' },
      prompt: 'verify finding', provider: 'anthropic', model: CHEAP_MODEL,
      estimatedCents: 10, maxEstimatedCents: 25, allowedProviders: ['anthropic'],
      callModelFn: async () => {
        modelCalls += 1;
        if (modelCalls > 3) gate.release();
        await gate.promise;
        return { text: 'confirmed', tokensIn: 100, tokensOut: 50, actualCents: 10 };
      },
    });
    const pending = [0, 1, 2, 3].map(callOne);
    await Promise.race(pending);
    gate.release();
    const outcomes = await Promise.all(pending);
    assert.equal(outcomes.filter((o) => o.ok).length, 3);
    const blocked = outcomes.filter((o) => !o.ok);
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].reason, 'budget_exhausted');
    assert.equal(modelCalls, 3);
    assert.equal(sql.rows.length, 3, 'settled once per call without double-recording');
  });

  it('forensic second-opinion CONTROL PAIR: paid/BYOK skip server:gatetest; failed settle propagates settlement_failed without double-recording', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0.35';
    const paidSql = makeLedgerSql();
    const paidOut = await guard.withPaidRun(true, () => requestGuardedSecondOpinion({
      sql: paidSql, finding: { id: 'f-paid', detail: 'sql injection' },
      prompt: 'verify finding', provider: 'anthropic', model: CHEAP_MODEL,
      estimatedCents: 10, maxEstimatedCents: 25, allowedProviders: ['anthropic'],
      callModelFn: async () => ({ text: 'confirmed', tokensIn: 100, tokensOut: 50, actualCents: 10 }),
    }));
    assert.equal(paidOut.ok, true);
    assert.deepEqual(paidOut.usageReceipt, { recorded: false, reason: 'paid-run' });
    assert.equal(paidSql.queries.length, 0, 'paid Forensic run never writes to server:gatetest');

    const byokSql = makeLedgerSql();
    const byokOut = await requestGuardedSecondOpinion({
      sql: byokSql, isCustomerKey: true, finding: { id: 'f-byok', detail: 'sql injection' },
      prompt: 'verify finding', provider: 'anthropic', model: CHEAP_MODEL,
      estimatedCents: 10, maxEstimatedCents: 25, allowedProviders: ['anthropic'],
      callModelFn: async () => ({ text: 'confirmed', tokensIn: 100, tokensOut: 50, actualCents: 10 }),
    });
    assert.equal(byokOut.ok, true);
    assert.deepEqual(byokOut.usageReceipt, { recorded: false, reason: 'byok' });
    assert.equal(byokSql.queries.length, 0);

    // Failed settlement fails closed (settlement_failed) and never falls through to recordServerSpend.
    let insertAttempts = 0;
    const baseSql = makeLedgerSql();
    const failSettleSql = (strings, ...values) => {
      const text = (typeof strings === 'string' ? strings : strings.join('?')).trim();
      if (/^INSERT INTO usage_events/i.test(text)) {
        insertAttempts += 1;
        return Promise.reject(new Error('settle write error'));
      }
      return baseSql(strings, ...values);
    };
    const failed = await requestGuardedSecondOpinion({
      sql: failSettleSql, finding: { id: 'f-fail', detail: 'sql injection' },
      prompt: 'verify finding', provider: 'anthropic', model: CHEAP_MODEL,
      estimatedCents: 10, maxEstimatedCents: 25, allowedProviders: ['anthropic'],
      callModelFn: async () => ({ text: 'confirmed', tokensIn: 100, tokensOut: 50, actualCents: 10 }),
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 'NOT CHECKED');
    assert.equal(failed.reason, 'settlement_failed');
    assert.equal(failed.settled, false);
    assert.equal(failed.metered, false);
    assert.equal(insertAttempts, 1, 'failed settle never falls through to a duplicate recordServerSpend insert');
  });

  it('hosted aiReview: 4 parallel calls against ceiling fitting 3 -> strictly 3 call Anthropic, 1 honestly skipped', async () => {
    const ctx = { owner: 'o', repo: 'r', files: ['src/a.js'], fileContents: [{ path: 'src/a.js', content: 'export const x = 1;\n' }] };
    const { buildAiReviewPrompt } = require('../website/app/lib/fix-path-screening');
    const perCallEst = usdFor(CHEAP_MODEL, Math.max(1, Math.ceil(buildAiReviewPrompt(ctx.fileContents).length / 4)), 4096);
    process.env.GATETEST_DAILY_API_BUDGET_USD = (perCallEst * 3.5).toFixed(6);
    process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
    process.env.ANTHROPIC_API_KEY = 'sk-server-key';
    process.env.ANTHROPIC_BASE_URL = 'https://93.184.216.34';
    neonState.sql = makeLedgerSql();

    let modelCalls = 0;
    const gate = makeGate();
    mock.method(globalThis, 'fetch', async () => {
      modelCalls += 1;
      if (modelCalls > 3) gate.release();
      await gate.promise;
      return { ok: true, status: 200, text: async () => JSON.stringify({ usage: { input_tokens: 500, output_tokens: 100 }, content: [{ type: 'text', text: '[]' }] }) };
    });
    const { aiReview } = loadRoute('website/app/lib/scan-modules/ai.ts', {});
    const pending = [0, 1, 2, 3].map(() => aiReview(ctx));
    await Promise.race(pending);
    gate.release();
    const outcomes = await Promise.all(pending);
    assert.equal(outcomes.filter((o) => !o.skipped).length, 3);
    const skipped = outcomes.filter((o) => o.skipped);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0].skipped, /not checked: daily AI budget reached/);
    assert.equal(modelCalls, 3);
    assert.equal(neonState.sql.rows.length, 3);
  });
});
