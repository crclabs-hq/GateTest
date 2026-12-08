'use strict';

/** [GT-F.104] Daily server-key spend guard & ledger recording in hosted CLI engine dispatch. */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const guard = require('../website/app/lib/server-spend-guard');
const engineGuard = require('../website/app/lib/engine-spend-guard');
const { notCheckedSentence } = require('../website/app/lib/gate-verdict');
const { FORBIDDEN, GLOBAL_ALLOW } = require('./helpers/vendor-names');
const { loadTsTree } = require('./helpers/load-ts-tree');
const schemaLedger = require('./helpers/schema-ledger');

const T0 = new Date('2026-12-08T01:00:00Z');
const ENV_KEYS = ['GATETEST_DAILY_API_BUDGET_USD', 'DATABASE_URL', 'ANTHROPIC_API_KEY', 'GATETEST_DISABLE_CLI_ENGINE'];
const neutralOf = (text) => GLOBAL_ALLOW.reduce((t, a) => t.split(a).join(' '), String(text || ''));

function makeLedgerSql(initialSpentUsd = 0) {
  const day = T0.toISOString().slice(0, 10);
  const rows = initialSpentUsd > 0 ? [{ day, surface: 'api', key_owner: 'gatetest', events: 1, modules_run: 0, findings_total: 0, findings_blocking: 0, ai_calls: 1, tokens_in: 0, tokens_out: 0, usd_estimated: initialSpentUsd }] : [];
  const queries = [];
  const sql = (strings, ...values) => {
    const text = (typeof strings === 'string' ? strings : strings.join('?')).replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    if (/^INSERT INTO usage_events/i.test(text)) {
      rows.push({ day, surface: 'api', key_owner: 'gatetest', events: 1, modules_run: 0, findings_total: 0, findings_blocking: 0, ai_calls: Number(values[8]) || 0, tokens_in: Number(values[9]) || 0, tokens_out: Number(values[10]) || 0, usd_estimated: Number(values[11]) || 0 });
      return Promise.resolve([{ id: rows.length }]);
    }
    if (/^SELECT/i.test(text) && /FROM usage_events/i.test(text)) return Promise.resolve([...rows]);
    return Promise.resolve([]);
  };
  sql.rows = rows;
  sql.queries = queries;
  sql.usageInserts = () => queries.filter((q) => /^INSERT INTO usage_events/i.test(q.text));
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

let savedEnv; let restoreNeon; let restoreConsole;
beforeEach(() => {
  schemaLedger.at(1);
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  const w = mock.method(console, 'warn', () => {});
  const e = mock.method(console, 'error', () => {});
  restoreConsole = () => { w.mock.restore(); e.mock.restore(); };
  neonState.sql = makeLedgerSql(0);
  restoreNeon = hookNeon();
});

afterEach(() => {
  schemaLedger.reset();
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  if (restoreNeon) { restoreNeon(); restoreNeon = null; }
  if (restoreConsole) restoreConsole();
  mock.restoreAll();
});

describe('[GT-F.104] engine-spend-guard pure helper controls', () => {
  it('deterministic and quick tiers never receive the AI key and never query the ledger', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = makeLedgerSql(10);
    for (const tier of ['deterministic', 'quick']) {
      const dec = await engineGuard.decideEngineAiKeyAccess({ tier, sql, now: T0 });
      assert.deepEqual([dec.allowAiKey, dec.guarded, dec.blockedByCeiling, dec.reason, dec.reservation], [false, false, false, 'tier-no-ai', null]);
      const settled = await engineGuard.settleEngineAiSpend({ guardDecision: dec, cliResult: { modules: [{ name: 'aiReview', costUsd: 0.5 }] }, owner: 'o', repo: 'r', tier, sql, now: T0 });
      assert.equal(settled.recorded, false);
    }
    assert.equal(sql.queries.length, 0, 'non-AI tiers issue zero DB queries');
  });

  it('positive control (under ceiling): grants allowAiKey and books exact USD cost under server:gatetest', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = makeLedgerSql(1);
    const dec = await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql, now: T0, repo: 'acme/app' });
    assert.deepEqual([dec.allowAiKey, dec.guarded, dec.blockedByCeiling, dec.reservation.reserved], [true, true, false, true]);
    const cliResult = {
      modules: [
        { name: 'security', status: 'passed', checks: 5, issues: 0, duration: 10 },
        { name: 'aiReview', status: 'passed', checks: 2, issues: 0, duration: 50, costUsd: 0.1234, tokensIn: 4000, tokensOut: 1200 },
      ],
    };
    const out = await engineGuard.settleEngineAiSpend({ guardDecision: dec, cliResult, owner: 'acme', repo: 'app', tier: 'full', sql, now: T0 });
    assert.deepEqual([out.settled, out.recorded, out.costUsd], [true, true, 0.1234]);
    const inserts = sql.usageInserts();
    assert.equal(inserts.length, 1);
    for (const expected of [guard.SERVER_ACCOUNT_KEY, 'scan-engine-dispatch', 4000, 1200, 0.1234]) {
      assert.ok(inserts[0].values.includes(expected), `expected ledger row to include ${expected}`);
    }
  });

  it('negative controls (at ceiling, invalid budget, DB error, missing DB): fail closed with vendor-neutral reason', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const atCap = await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql: makeLedgerSql(10), now: T0 });
    assert.deepEqual([atCap.allowAiKey, atCap.blockedByCeiling, atCap.reason, atCap.notCheckedCode], [false, true, 'daily-budget-reached', 'daily_budget_reached']);
    assert.match(atCap.notCheckedReason, /not checked: daily AI budget reached/i);
    assert.doesNotMatch(neutralOf(atCap.notCheckedReason), FORBIDDEN);

    for (const bad of ['abc', '0', '-5']) {
      process.env.GATETEST_DAILY_API_BUDGET_USD = bad;
      const mis = await engineGuard.decideEngineAiKeyAccess({ tier: 'nuclear', sql: makeLedgerSql(0), now: T0 });
      assert.deepEqual([mis.allowAiKey, mis.blockedByCeiling, mis.reason], [false, true, 'misconfigured'], bad);
      assert.doesNotMatch(neutralOf(mis.notCheckedReason), FORBIDDEN);
    }

    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const dbErr = await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql: () => Promise.reject(new Error('pg refused')), now: T0 });
    assert.deepEqual([dbErr.allowAiKey, dbErr.blockedByCeiling, dbErr.reason], [false, true, 'ledger-unavailable']);
    assert.doesNotMatch(neutralOf(dbErr.notCheckedReason), FORBIDDEN);

    const noDb = await engineGuard.decideEngineAiKeyAccess({ tier: 'full', now: T0 });
    assert.deepEqual([noDb.allowAiKey, noDb.blockedByCeiling, noDb.reason], [false, true, 'ledger-unavailable']);
  });

  it('paid run control (withPaidRun): allowed even at ceiling with zero server:gatetest rows', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = makeLedgerSql(10);
    const paid = await guard.withPaidRun(true, async () => {
      const dec = await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql, now: T0 });
      const settled = await engineGuard.settleEngineAiSpend({ guardDecision: dec, cliResult: { modules: [{ name: 'aiReview', costUsd: 0.45, tokensIn: 10000, tokensOut: 2000 }] }, owner: 'cust', repo: 'prod', tier: 'full', sql, now: T0 });
      return { dec, settled };
    });
    assert.deepEqual([paid.dec.allowAiKey, paid.dec.guarded, paid.dec.reason, paid.settled.recorded, sql.queries.length], [true, false, 'paid-run', false, 0]);
    const unpaid = await guard.withPaidRun(false, () => engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql, now: T0 }));
    assert.deepEqual([unpaid.allowAiKey, unpaid.blockedByCeiling], [false, true]);
  });

  it('extractEngineAiCost sums micro-dollars accurately without double-counting and handles crashes/errors safely', async () => {
    const fromMods = engineGuard.extractEngineAiCost({
      modules: [
        { name: 'aiReview', costUsd: 0.1, inputTokens: 1000, outputTokens: 200, model: 'claude-haiku-4-5' },
        { name: 'fakeFixDetector', costUsd: 0.2, tokensIn: 500, tokensOut: 100 },
        { name: 'syntax', costUsd: Number.NaN, tokensIn: -10 },
      ],
      engineMeta: { aiCostUsd: 0.3, tokens: { input: 1500, output: 300 } },
    });
    assert.deepEqual([fromMods.costUsd, fromMods.inputTokens, fromMods.outputTokens, fromMods.aiModulesWithCost], [0.3, 1500, 300, ['aiReview', 'fakeFixDetector']]);
    const fromMeta = engineGuard.extractEngineAiCost({ modules: [{ name: 'syntax' }], engineMeta: { aiCostUsd: 0.042, tokens: { input: 800, output: 150 }, aiModel: 'claude-sonnet-5' } });
    assert.deepEqual([fromMeta.costUsd, fromMeta.inputTokens, fromMeta.outputTokens, fromMeta.models], [0.042, 800, 150, ['claude-sonnet-5']]);

    process.env.GATETEST_DAILY_API_BUDGET_USD = '0.06';
    const sql = makeLedgerSql(0);
    const dec1 = await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql, now: T0, estimateUsd: 0.05 });
    assert.equal((await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql, now: T0, estimateUsd: 0.05 })).allowAiKey, false);
    assert.equal((await engineGuard.settleEngineAiSpend({ guardDecision: dec1, cliResult: null, owner: 'o', repo: 'r', tier: 'full', sql, now: T0, releaseReason: 'engine-failed' })).released, true);
    const dec2 = await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql, now: T0, estimateUsd: 0.05 });
    assert.equal(dec2.allowAiKey, true, 'released headroom is reusable');
    const failSettle = await engineGuard.settleEngineAiSpend({ guardDecision: dec2, cliResult: { modules: [{ name: 'aiReview', costUsd: 0.02 }] }, owner: 'o', repo: 'r', tier: 'full', sql, now: T0, settleReservation: async () => { throw new Error('db timeout'); } });
    assert.deepEqual([failSettle.reason, failSettle.recorded], ['settlement-failed', false]);
  });
});

describe('[GT-F.104] real scan-engine-dispatch.ts wiring', () => {
  const BASE = { owner: 'acme', repo: 'demo', files: ['index.js'], fileContents: [{ path: 'index.js', content: 'module.exports = 1;\n' }] };
  const loadDispatch = (runFullEngineInChild) => loadTsTree('app/lib/scan-engine-dispatch.ts', { './cli-engine-runner': { runFullEngineInChild, HOSTED_UNSAFE_MODULES: [] } });

  it('under ceiling: passes allowAiKey=true and books exact CLI AI cost to server:gatetest', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
    neonState.sql = makeLedgerSql(1);
    const seen = [];
    const dispatch = loadDispatch(async (opts) => {
      seen.push(opts.allowAiKey);
      return { modules: [{ name: 'syntax', status: 'passed', checks: 2, issues: 0, duration: 5 }, { name: 'aiReview', status: 'passed', checks: 1, issues: 0, duration: 40, costUsd: 0.075, tokensIn: 2500, tokensOut: 600 }], totalIssues: 0, duration: 45, engine: 'cli', engineMeta: { gateStatus: 'PASSED' } };
    });
    const res = await dispatch.runEngineForTier({ ...BASE, tier: 'full' });
    assert.deepEqual(seen, [true]);
    assert.equal(res.engineMeta.aiSpendGuard, undefined);
    assert.equal(neonState.sql.usageInserts().length, 1);
    assert.ok(neonState.sql.usageInserts()[0].values.includes(0.075));
  });

  it('at ceiling: withholds AI key, runs deterministic modules, marks aiReview NOT CHECKED vendor-neutrally', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
    neonState.sql = makeLedgerSql(10);
    const seen = [];
    const dispatch = loadDispatch(async (opts) => {
      seen.push(opts.allowAiKey);
      return { modules: [{ name: 'syntax', status: 'passed', checks: 3, issues: 0, duration: 5 }, { name: 'aiReview', status: 'skipped', checks: 0, issues: 0, duration: 1, skipped: 'NOT CHECKED: AI code review skipped — set ANTHROPIC_API_KEY to enable', notChecked: 'AI code review skipped — set ANTHROPIC_API_KEY to enable' }], totalIssues: 0, duration: 6, engine: 'cli', engineMeta: { gateStatus: 'PASSED' } };
    });
    const res = await dispatch.runEngineForTier({ ...BASE, tier: 'full' });
    assert.deepEqual(seen, [false]);
    assert.equal(res.modules.find((m) => m.name === 'syntax').status, 'passed');
    const aiMod = res.modules.find((m) => m.name === 'aiReview');
    assert.equal(aiMod.status, 'skipped');
    assert.match(aiMod.notChecked, /not checked: daily AI budget reached/i);
    assert.doesNotMatch(neutralOf(aiMod.notChecked), FORBIDDEN);
    assert.doesNotMatch(aiMod.skipped, /ANTHROPIC|claude/i);
    assert.deepEqual([res.engineMeta.aiSpendGuard.allowed, res.engineMeta.aiSpendGuard.reason], [false, 'daily-budget-reached']);
    assert.match(notCheckedSentence(res), /`aiReview`/);
    assert.equal(neonState.sql.usageInserts().length, 0);
  });

  it('paid run at ceiling grants allowAiKey=true with zero server rows; child crash releases reservation in finally', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0.06';
    process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
    neonState.sql = makeLedgerSql(0.06);
    const seen = [];
    const dispatchPaid = loadDispatch(async (opts) => { seen.push(opts.allowAiKey); return { modules: [{ name: 'aiReview', status: 'passed', checks: 1, issues: 0, duration: 10, costUsd: 0.04, tokensIn: 1000, tokensOut: 300 }], totalIssues: 0, duration: 10, engine: 'cli', engineMeta: { gateStatus: 'PASSED' } }; });
    const paidRes = await guard.withPaidRun(true, () => dispatchPaid.runEngineForTier({ ...BASE, tier: 'full' }));
    assert.deepEqual([seen, paidRes.engineMeta.aiSpendGuard, neonState.sql.usageInserts().length], [[true], undefined, 0]);

    neonState.sql = makeLedgerSql(0);
    const dispatchCrash = loadDispatch(async () => { const err = new Error('boom'); err.engineReason = 'engine:crashed'; throw err; });
    const crashed = await dispatchCrash.runEngineForTier({ ...BASE, tier: 'full' });
    assert.deepEqual([crashed.engineMeta.gateStatus, crashed.engineMeta.engineReason], ['NOT_CHECKED', 'engine:crashed']);
    assert.equal((await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql: neonState.sql, now: T0 })).allowAiKey, true, 'reservation released in finally');
  });
});
