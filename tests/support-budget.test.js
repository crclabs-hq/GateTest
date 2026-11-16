// =============================================================================
// SUPPORT AI BUDGET — lib/support/budget.js
// =============================================================================
// Every gate, in order, with its control pair: the same call with that one
// gate open is allowed. Plus the worst-case pricing that keeps one call from
// carrying the day past the cap, and the env catalogue entries.
// =============================================================================

const { describe, it } = require('node:test');
const schemaLedger = require('./helpers/schema-ledger');
require('node:test').beforeEach(() => schemaLedger.at(1));
require('node:test').afterEach(() => schemaLedger.reset());
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const budget = require('../website/app/lib/support/budget');
const { MODEL_PRICING } = require('../src/core/budget-tracker');
const hosted = require('../website/app/lib/budget-tracker');
const { recordServerSpend } = require('../website/app/lib/server-spend-guard');
const { armedDeps, NOW } = require('./helpers/support-deps');

const CALL = Object.freeze({ conversationId: 'c1', ipKey: 'ip1', worstCaseMicros: 10_000 });

function gateDeps(overrides = {}) {
  const d = armedDeps();
  return { env: d.env, sql: d.sql, now: NOW, apiKey: d.apiKey, isModelEnabled: d.isModelEnabled, counters: d.counters, spendGuard: d.spendGuard, ...overrides };
}

describe('supportModelGate — each refusal and its control', () => {
  it('all gates open → allowed (the positive control every refusal below is measured against)', async () => {
    const g = await budget.supportModelGate(gateDeps(), CALL);
    assert.equal(g.allowed, true);
    assert.equal(g.capMicros, 10_000_000);
  });

  const refusals = [
    ['cap unset', (d) => { delete d.env.GATETEST_SUPPORT_DAILY_AI_BUDGET_USD; }, budget.REASON_NOT_CONFIGURED, 'off'],
    ['cap blank', (d) => { d.env.GATETEST_SUPPORT_DAILY_AI_BUDGET_USD = '  '; }, budget.REASON_NOT_CONFIGURED, 'off'],
    ['cap zero', (d) => { d.env.GATETEST_SUPPORT_DAILY_AI_BUDGET_USD = '0'; }, budget.REASON_MISCONFIGURED, 'off'],
    ['cap nonsense', (d) => { d.env.GATETEST_SUPPORT_DAILY_AI_BUDGET_USD = 'ten'; }, budget.REASON_MISCONFIGURED, 'off'],
    ['no API key', (d) => { d.apiKey = ''; }, budget.REASON_NO_API_KEY, 'off'],
    ['caps env nonsense', (d) => { d.env[budget.MAX_CALLS_PER_IP_ENV] = '-3'; }, budget.REASON_CAPS_MISCONFIGURED, 'off'],
    ['control off', (d) => { d.isModelEnabled = async () => false; }, budget.REASON_CONTROL_OFF, 'off'],
    ['control absent', (d) => { delete d.isModelEnabled; }, budget.REASON_CONTROL_OFF, 'off'],
    ['control read throws', (d) => { d.isModelEnabled = async () => { throw new Error('db'); }; }, budget.REASON_CONTROL_OFF, 'off'],
    ['control returns truthy non-true', (d) => { d.isModelEnabled = async () => 'on'; }, budget.REASON_CONTROL_OFF, 'off'],
    ['counters absent', (d) => { delete d.counters; }, budget.REASON_COUNTERS_UNAVAILABLE, 'unavailable'],
    ['counters throw', (d) => { d.counters = { read: async () => { throw new Error('db'); } }; }, budget.REASON_COUNTERS_UNAVAILABLE, 'unavailable'],
    ['counters malformed', (d) => { d.counters = { read: async () => ({ conversationCalls: '3' }) }; }, budget.REASON_COUNTERS_UNAVAILABLE, 'unavailable'],
    ['conversation cap', (d) => { d.counters.state.conversationCalls = budget.DEFAULT_MAX_CALLS_PER_CONVERSATION; }, budget.REASON_CONVERSATION_CAP, 'capped'],
    ['per-IP cap', (d) => { d.counters.state.ipCallsToday = budget.DEFAULT_MAX_CALLS_PER_IP_PER_DAY; }, budget.REASON_IP_CAP, 'capped'],
    ['per-IP cap from env', (d) => { d.env[budget.MAX_CALLS_PER_IP_ENV] = '2'; d.counters.state.ipCallsToday = 2; }, budget.REASON_IP_CAP, 'capped'],
    ['platform ceiling', (d) => { d.spendGuard = { checkServerSpend: async () => ({ allowed: false, reason: 'daily-budget-reached' }) }; }, `${budget.REASON_PLATFORM_PREFIX}daily-budget-reached`, 'capped'],
    ['no ledger', (d) => { delete d.sql; }, budget.REASON_LEDGER_UNAVAILABLE, 'unavailable'],
    ['ledger throws', (d) => { d.sql = async () => { throw new Error('db'); }; }, budget.REASON_LEDGER_UNAVAILABLE, 'unavailable'],
  ];
  for (const [name, mutate, reason, state] of refusals) {
    it(`refuses: ${name}`, async () => {
      const d = gateDeps();
      mutate(d);
      const g = await budget.supportModelGate(d, CALL);
      assert.equal(g.allowed, false);
      assert.equal(g.reason, reason);
      assert.equal(g.state, state);
    });
  }

  it('the daily cap counts support spend only, and refuses when spent + this call\'s worst case would pass it', async () => {
    const d = gateDeps({ env: { GATETEST_SUPPORT_DAILY_AI_BUDGET_USD: '1' } });
    // $0.90 of support spend and $50 of some other route today.
    await recordServerSpend({ sql: d.sql, route: budget.ROUTE_ANSWER, model: 'claude-opus-5-5', inputTokens: 100_000, outputTokens: 25_000, now: NOW });
    await recordServerSpend({ sql: d.sql, route: '/api/chat', model: 'claude-opus-5-5', inputTokens: 10_000_000, outputTokens: 500_000, now: NOW });
    const spent = await budget.supportSpentTodayMicros(d.sql, NOW);
    assert.equal(spent, 900_000);
    const fits = await budget.supportModelGate(d, { ...CALL, worstCaseMicros: 100_000 });
    assert.equal(fits.allowed, true, 'exactly at the cap is allowed');
    const over = await budget.supportModelGate(d, { ...CALL, worstCaseMicros: 100_001 });
    assert.equal(over.allowed, false);
    assert.equal(over.reason, budget.REASON_DAILY_CAP);
  });

  it("yesterday's spend does not count against today", async () => {
    const d = gateDeps({ env: { GATETEST_SUPPORT_DAILY_AI_BUDGET_USD: '1' } });
    await recordServerSpend({ sql: d.sql, route: budget.ROUTE_ESCALATE, model: 'claude-opus-5-5', inputTokens: 1_000_000, outputTokens: 0, now: new Date('2026-10-24T23:59:00Z') });
    assert.equal(await budget.supportSpentTodayMicros(d.sql, NOW), 0);
  });
});

describe('worstCaseMicros', () => {
  it('prices the prompt as cache writes and every allowed output token, integer micro-dollars', () => {
    // 3000 chars → 1000 tokens → 1250 write-tokens at $0.10/MTok = 125 micros; 2048 out at $0.50 = 1024.
    assert.equal(budget.worstCaseMicros({ model: 'claude-haiku-5-5', promptChars: 3000, maxTokens: 2048 }), 125 + 1024);
  });
  it('a fallback attempt adds one more at the dearest known rate', () => {
    const plain = budget.worstCaseMicros({ model: 'claude-opus-5-5', promptChars: 3000, maxTokens: 1000 });
    const withFb = budget.worstCaseMicros({ model: 'claude-opus-5-5', promptChars: 3000, maxTokens: 1000, withFallback: true });
    const dearest = Object.values(MODEL_PRICING).reduce((w, r) => (r.output > w.output ? r : w));
    assert.equal(withFb - plain, Math.ceil(1250 * dearest.input) + Math.ceil(1000 * dearest.output));
  });
  it('an unpriced model is priced at the dearest rate, never at zero', () => {
    assert.ok(budget.worstCaseMicros({ model: 'claude-unknown-9', promptChars: 3000, maxTokens: 1000 }) >= 1000 * 50);
  });
});

describe('the price table has rows for both support models, equal in both twins', () => {
  it('Opus 5.5 at $4/$20 and Haiku 5.5 at $0.10/$0.50 per MTok (claude-api reference 2026-10-25)', () => {
    for (const table of [MODEL_PRICING, hosted.MODEL_PRICING]) {
      assert.deepEqual(table['claude-opus-5-5'], { input: 4, output: 20 });
      assert.deepEqual(table['claude-haiku-5-5'], { input: 0.1, output: 0.5 });
    }
  });
});

describe('modelStateFor — the honest UI state for each reason', () => {
  it('maps every reason', () => {
    assert.equal(budget.modelStateFor(budget.REASON_NOT_CONFIGURED), 'off');
    assert.equal(budget.modelStateFor(budget.REASON_CONTROL_OFF), 'off');
    assert.equal(budget.modelStateFor(budget.REASON_DAILY_CAP), 'capped');
    assert.equal(budget.modelStateFor(`${budget.REASON_PLATFORM_PREFIX}x`), 'capped');
    assert.equal(budget.modelStateFor(budget.REASON_LEDGER_UNAVAILABLE), 'unavailable');
  });
});

describe('env catalogue: the three support variables are listed with a reason, names only', () => {
  const catalogue = require('../website/app/lib/env-catalogue');
  const names = [budget.SUPPORT_DAILY_AI_BUDGET_ENV, budget.MAX_CALLS_PER_CONVERSATION_ENV, budget.MAX_CALLS_PER_IP_ENV];
  it('each is OPTIONAL with a why', () => {
    for (const n of names) {
      assert.ok(catalogue.OPTIONAL.includes(n), `${n} not in OPTIONAL`);
      const why = catalogue.OPTIONAL_WHY[n];
      assert.ok(typeof why === 'string' && why.length > 20, `${n} has no why`);
    }
  });
  it('budget.js holds no USD literal for the cap — the number is Craig\'s, in the env', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'support', 'budget.js'), 'utf8');
    assert.doesNotMatch(src, /DAILY_AI_BUDGET_USD\s*=\s*\d|DEFAULT_[A-Z_]*USD/);
  });
});
