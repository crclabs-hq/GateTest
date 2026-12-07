'use strict';

/** GT-F.45 / KI #78 — FALLBACK_MODEL refusal retry under server-spend-guard (control pairs + caller wiring). */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const cliModels = require('../src/core/engine-models');
const webModels = require('../website/app/lib/engine-models');
const { aiCallError } = require('../src/core/ai-call-errors');
const { usdFor } = require('../src/core/budget-tracker');
const { createTrackerForTier } = require('../website/app/lib/budget-tracker');
const { SERVER_ACCOUNT_KEY, checkFallbackSpendBudget, executeWithFallbackRetry, describeNotChecked } = require('../website/app/lib/server-spend-guard');
const { aiFix } = require('../src/core/ai-fix-engine');
const { loadRoute } = require('./helpers/route-harness');
const schemaLedger = require('./helpers/schema-ledger');

function makeFakeSql({ spentUsd = 0 } = {}) {
  const queries = [];
  const sql = (strings, ...values) => {
    const text = (typeof strings === 'string' ? strings : strings.join('?')).replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    if (/^(CREATE|ALTER)/i.test(text)) return Promise.resolve([]);
    if (/^SELECT/i.test(text) && /FROM usage_events/i.test(text)) {
      return Promise.resolve([{ day: '2026-12-05', surface: 'api', key_owner: 'gatetest', events: 1, modules_run: 0, findings_total: 0, findings_blocking: 0, ai_calls: 1, tokens_in: 0, tokens_out: 0, usd_estimated: spentUsd }]);
    }
    return /^INSERT INTO usage_events/i.test(text) ? Promise.resolve([{ id: 400 + queries.length }]) : Promise.resolve([]);
  };
  sql.usageInserts = () => queries.filter((q) => /^INSERT INTO usage_events/i.test(q.text));
  return sql;
}

const refusalRes = (model, inTok = 1000, outTok = 10) => ({ status: 200, data: { model, stop_reason: 'refusal', usage: { input_tokens: inTok, output_tokens: outTok }, content: [] } });
const ENV_KEYS = ['GATETEST_DAILY_API_BUDGET_USD', 'DATABASE_URL', 'ANTHROPIC_API_KEY'];
let savedEnv;

beforeEach(() => {
  schemaLedger.at(1);
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  schemaLedger.reset();
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  mock.restoreAll();
});

describe('engine-models refusal detection & fallback helpers (both twins)', () => {
  for (const [label, mod] of [['src/core', cliModels], ['website', webModels]]) {
    it(`${label}: detects refusal signals without false-triggering on clean responses`, () => {
      assert.equal(mod.MAX_FALLBACK_RETRIES, 1);
      assert.equal(mod.resolveFallbackModel(mod.FIX_MODEL), mod.FALLBACK_MODEL);
      assert.equal(mod.resolveFallbackModel(mod.FALLBACK_MODEL), null);
      for (const s of [refusalRes(mod.FIX_MODEL), { refusal: 'policy' }, { error: { type: 'content_policy_violation', message: 'blocked' } }, { error: { message: 'Output blocked by content filtering policy' } }, aiCallError('refusal', 200), { content: [{ type: 'text', text: 'I cannot help with that.' }] }, 'As an AI, I cannot edit this.']) {
        assert.equal(mod.isRefusalResponse(s), true);
      }
      assert.equal(mod.isRefusalResponse({ status: 200, data: { model: 'claude-fable-5', content: [] } }, { model: 'claude-fable-5' }), true);
      for (const ok of [{ status: 200, data: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'const x = 1;' }] } }, { error: { type: 'overloaded_error', message: 'Overloaded' } }, null]) {
        assert.equal(mod.isRefusalResponse(ok), false);
      }
      assert.equal(mod.isRefusalResponse({ status: 200, data: { content: [] } }, { model: 'claude-sonnet-5' }), false);
    });
  }
});

describe('executeWithFallbackRetry under server-spend-guard — control pairs', () => {
  it('POSITIVE CONTROL: primary refuses -> retries ONCE on FALLBACK_MODEL and writes a ledger row', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '50';
    const sql = makeFakeSql({ spentUsd: 2 });
    const tracker = createTrackerForTier('scan_fix');
    const calls = [];
    const fallbackPayload = { status: 200, data: { model: webModels.FALLBACK_MODEL, stop_reason: 'end_turn', usage: { input_tokens: 4000, output_tokens: 1200 }, content: [{ type: 'text', text: 'const safe = true;' }] } };

    const res = await executeWithFallbackRetry({
      primaryModel: webModels.FIX_MODEL, route: '/api/scan/fix', tier: 'scan_fix', tracker, sql, maxOutputTokens: 2000,
      invoke: async (model, meta) => { calls.push({ model, isFallback: meta.isFallback }); return meta.attempt === 1 ? refusalRes(model, 4000, 20) : fallbackPayload; },
    });

    assert.equal(res.ok, true);
    assert.equal(res.retried, true);
    assert.equal(res.model, webModels.FALLBACK_MODEL);
    assert.deepEqual(res.response, fallbackPayload);
    assert.deepEqual(calls, [{ model: webModels.FIX_MODEL, isFallback: false }, { model: webModels.FALLBACK_MODEL, isFallback: true }]);
    const expectedUsd = usdFor(webModels.FALLBACK_MODEL, 4000, 1200);
    assert.equal(res.ledger.recorded, true);
    assert.equal(res.ledger.route, '/api/scan/fix:fallback');
    assert.ok(Math.abs(res.ledger.usdEstimated - expectedUsd) < 1e-9);
    const ins = sql.usageInserts();
    assert.equal(ins.length, 1);
    assert.ok(ins[0].values.includes(SERVER_ACCOUNT_KEY) && ins[0].values.includes('deep') && ins[0].values.includes(4000) && ins[0].values.includes(1200));
    assert.equal(tracker.callCount, 2);
  });

  it('NEGATIVE CONTROL 1 (tier cap, projected cap, daily cap, aborted tracker): fails closed with 0 calls to FALLBACK_MODEL', async () => {
    const cases = [
      { opts: { tier: 'quick', spentUsd: 1.5, sql: makeFakeSql() }, reason: 'tier-budget-exceeded' },
      { opts: { tier: 'quick', spentUsd: 1.45, estimatedInputTokens: 2000, maxOutputTokens: 4096, sql: makeFakeSql() }, reason: 'tier-budget-exceeded' },
      { env: '10', opts: { tier: 'scan_fix', sql: makeFakeSql({ spentUsd: 10 }) }, reason: 'daily-budget-reached' },
    ];
    for (const c of cases) {
      if (c.env) process.env.GATETEST_DAILY_API_BUDGET_USD = c.env; else delete process.env.GATETEST_DAILY_API_BUDGET_USD;
      const calls = [];
      const res = await executeWithFallbackRetry({ primaryModel: webModels.FIX_MODEL, route: '/api/scan/fix', ...c.opts, invoke: async (m) => { calls.push(m); return refusalRes(m); } });
      assert.equal(res.ok, false);
      assert.equal(res.retried, false);
      assert.equal(res.fallbackBlocked, true);
      assert.equal(res.fallbackBlockedReason, c.reason);
      assert.deepEqual(calls, [webModels.FIX_MODEL]);
      assert.equal(c.opts.sql.usageInserts().length, 0);
      assert.match(describeNotChecked({ reason: res.fallbackBlockedReason }).message, /^not checked: /);
    }
    const tracker = createTrackerForTier('quick');
    tracker.record('{}', { status: 200, data: { usage: { input_tokens: 100_000, output_tokens: 100_000 } } }, 'claude-fable-5');
    const calls = [];
    const res = await executeWithFallbackRetry({ primaryModel: webModels.FIX_MODEL, tier: 'quick', tracker, sql: makeFakeSql(), invoke: async (m) => { calls.push(m); return refusalRes(m); } });
    assert.equal(res.fallbackBlockedReason, 'tier-budget-exceeded');
    assert.deepEqual(calls, [webModels.FIX_MODEL]);
    assert.equal((await checkFallbackSpendBudget({ tierCapUsd: -1 })).reason, 'tier-cap-misconfigured');
  });

  it('NEGATIVE CONTROL 2 (no refusal): primary succeeds -> 0 calls to FALLBACK_MODEL and 0 fallback ledger rows', async () => {
    const sql = makeFakeSql();
    const calls = [];
    const ok = { status: 200, data: { model: webModels.FIX_MODEL, stop_reason: 'end_turn', usage: { input_tokens: 500, output_tokens: 200 }, content: [{ type: 'text', text: 'export const x = 1;' }] } };
    const res = await executeWithFallbackRetry({ primaryModel: webModels.FIX_MODEL, tier: 'scan_fix', sql, invoke: async (m) => { calls.push(m); return ok; } });
    assert.equal(res.ok, true);
    assert.equal(res.retried, false);
    assert.deepEqual(calls, [webModels.FIX_MODEL]);
    assert.equal(sql.usageInserts().length, 0);
  });

  it('NEGATIVE CONTROL 3 (double refusal): primary AND fallback refuse -> stops after 1 retry (never loops)', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '50';
    const sql = makeFakeSql({ spentUsd: 1 });
    const calls = [];
    const res = await executeWithFallbackRetry({ primaryModel: webModels.FIX_MODEL, route: '/api/scan/fix', tier: 'scan_fix', sql, invoke: async (m) => { calls.push(m); return refusalRes(m, 1500, 15); } });
    assert.equal(res.ok, false);
    assert.equal(res.retried, true);
    assert.equal(res.fallbackRefused, true);
    assert.deepEqual(calls, [webModels.FIX_MODEL, webModels.FALLBACK_MODEL]);
    assert.equal(sql.usageInserts().length, 1);
  });

  it('guardrails: same-model does not self-retry, BYOK skips server ledger, non-refusal throws propagate', async () => {
    const sql = makeFakeSql();
    assert.equal((await executeWithFallbackRetry({ primaryModel: webModels.FALLBACK_MODEL, tier: 'scan_fix', sql, invoke: async (m) => refusalRes(m) })).fallbackBlockedReason, 'same-model');
    const byokSql = makeFakeSql();
    const byok = await executeWithFallbackRetry({
      primaryModel: webModels.FIX_MODEL, tier: 'quick', spentUsd: 999, isCustomerKey: true, sql: byokSql,
      invoke: async (m, meta) => (meta.attempt === 1 ? refusalRes(m) : { status: 200, data: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } }),
    });
    assert.equal(byok.ok, true);
    assert.equal(byok.ledger.reason, 'byok');
    assert.equal(byokSql.usageInserts().length, 0);
    await assert.rejects(executeWithFallbackRetry({ primaryModel: webModels.FIX_MODEL, tier: 'scan_fix', sql, invoke: async () => { throw new Error('ECONNRESET'); } }), /ECONNRESET/);
  });
});

describe('production caller wiring (ai-fix-engine.js & scan-modules/ai.ts)', () => {
  it('src/core/ai-fix-engine.js retries once on FALLBACK_MODEL and honors aborted budgetTracker', async () => {
    const original = Array.from({ length: 50 }, (_, i) => `line${i + 1}`).join('\n');
    const filePath = path.join(os.tmpdir(), `gt-f45-fix-${Date.now()}-${Math.random().toString(36).slice(2)}.js`);
    fs.writeFileSync(filePath, original, 'utf8');
    try {
      const win = original.split('\n').slice(4, 45);
      win[20] = 'FIXED_BY_FALLBACK';
      const calls = [];
      const ok = await aiFix({ filePath, issueTitle: 'sec', issueMessage: 'fix line 25', lineNumber: 25, model: cliModels.FIX_MODEL, apiKey: 'k', _callAnthropic: async (_k, m) => { calls.push(m); if (m === cliModels.FIX_MODEL) throw aiCallError('refusal', 200); return win.join('\n'); } });
      assert.equal(ok.fixed, true);
      assert.deepEqual(calls, [cliModels.FIX_MODEL, cliModels.FALLBACK_MODEL]);
      const tracker = createTrackerForTier('quick');
      tracker.record('{}', { status: 200, data: { usage: { input_tokens: 100_000, output_tokens: 100_000 } } }, 'claude-fable-5');
      const bCalls = [];
      assert.equal((await aiFix({ filePath, issueTitle: 'sec', issueMessage: 'fix line 25', lineNumber: 25, model: cliModels.FIX_MODEL, apiKey: 'k', budgetTracker: tracker, _callAnthropic: async (_k, m) => { bCalls.push(m); throw aiCallError('refusal', 200); } })).fixed, false);
      assert.deepEqual(bCalls, [cliModels.FIX_MODEL]);
    } finally { fs.rmSync(filePath, { force: true }); }
  });

  it('website/app/lib/scan-modules/ai.ts retries once on FALLBACK_MODEL and records a fallback ledger row', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-server-key';
    process.env.GATETEST_DAILY_API_BUDGET_USD = '25';
    process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
    const fakeSql = makeFakeSql({ spentUsd: 1 });
    const realLoad = Module._load;
    Module._load = (req, ...rest) => (req === '@neondatabase/serverless' ? { neon: () => fakeSql } : realLoad.call(Module, req, ...rest));
    const models = [];
    mock.method(https, 'request', (_opts, cb) => {
      const req = Object.assign(new EventEmitter(), { setTimeout: () => {}, buf: '' });
      req.write = (c) => { req.buf += String(c); };
      req.end = () => {
        const { model } = JSON.parse(req.buf);
        models.push(model);
        const res = Object.assign(new EventEmitter(), { statusCode: 200 });
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify(models.length === 1
          ? { model, stop_reason: 'refusal', usage: { input_tokens: 600, output_tokens: 10 }, content: [] }
          : { model, stop_reason: 'end_turn', usage: { input_tokens: 600, output_tokens: 120 }, content: [{ type: 'text', text: '[{"file":"src/api/a.js","severity":"high","issue":"Missing validation","line":1}]' }] })));
        res.emit('end');
      };
      return req;
    });
    try {
      const { aiReview } = loadRoute('website/app/lib/scan-modules/ai.ts', {});
      const out = await aiReview({ owner: 'o', repo: 'r', files: ['src/api/a.js'], fileContents: [{ path: 'src/api/a.js', content: 'export const x = 1;\n' }] });
      assert.equal(out.skipped, undefined);
      assert.equal(out.issues, 1);
      assert.deepEqual(models, [webModels.CHEAP_MODEL, webModels.FALLBACK_MODEL]);
      assert.equal(fakeSql.usageInserts().length, 1);
      assert.ok(fakeSql.usageInserts()[0].values.includes('scan-modules/ai:fallback'));
    } finally { Module._load = realLoad; }
  });
});
