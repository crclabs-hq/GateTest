'use strict';

/** [GT-F.104] Daily server-key spend guard & real CLI engine AI usage settlement. */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const guard = require('../website/app/lib/server-spend-guard');
const engineGuard = require('../website/app/lib/engine-spend-guard');
const { runFullEngine } = require('../website/app/lib/cli-engine-runner');
const { notCheckedSentence } = require('../website/app/lib/gate-verdict');
const { FORBIDDEN, GLOBAL_ALLOW } = require('./helpers/vendor-names');
const { loadTsTree } = require('./helpers/load-ts-tree');
const schemaLedger = require('./helpers/schema-ledger');

const T0 = new Date('2026-12-08T01:00:00Z');
const ENV_KEYS = ['GATETEST_DAILY_API_BUDGET_USD', 'DATABASE_URL', 'ANTHROPIC_API_KEY', 'GATETEST_DISABLE_CLI_ENGINE'];
const neutralOf = (text) => GLOBAL_ALLOW.reduce((t, a) => t.split(a).join(' '), String(text || ''));
const SAMPLE_FILES = [{ path: 'package.json', content: '{"name":"demo","version":"1.0.0"}\n' }, { path: 'src/index.js', content: 'export function add(a, b) { return a + b; }\n' }];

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
  sql.rows = rows; sql.queries = queries;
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
  it('non-AI tiers and non-AI module scopes never receive the AI key or query the ledger', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = makeLedgerSql(10);
    for (const opts of [{ tier: 'deterministic' }, { tier: 'quick' }, { tier: 'full', modules: ['secrets', 'syntax'] }]) {
      const dec = await engineGuard.decideEngineAiKeyAccess({ ...opts, sql, now: T0 });
      assert.deepEqual([dec.allowAiKey, dec.guarded, dec.blockedByCeiling, dec.reservation], [false, false, false, null]);
      assert.equal(dec.reason, opts.modules ? 'modules-no-ai' : 'tier-no-ai');
      assert.equal((await engineGuard.settleEngineAiSpend({ guardDecision: dec, cliResult: { modules: [{ name: 'aiReview', costUsd: 0.5 }] }, owner: 'o', repo: 'r', tier: opts.tier, sql, now: T0 })).recorded, false);
    }
    assert.equal(sql.queries.length, 0, 'non-AI tiers & scopes issue zero DB queries');
    const aiScoped = await engineGuard.decideEngineAiKeyAccess({ tier: 'full', modules: ['secrets', 'aiReview'], sql, now: T0 });
    assert.deepEqual([aiScoped.allowAiKey, aiScoped.blockedByCeiling, aiScoped.reason], [false, true, 'daily-budget-reached']);
  });

  it('negative controls (at ceiling, invalid budget, DB error, missing DB) fail closed vendor-neutrally', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const atCap = await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql: makeLedgerSql(10), now: T0 });
    assert.deepEqual([atCap.allowAiKey, atCap.blockedByCeiling, atCap.reason, atCap.notCheckedCode], [false, true, 'daily-budget-reached', 'daily_budget_reached']);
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
    const noDb = await engineGuard.decideEngineAiKeyAccess({ tier: 'full', now: T0 });
    assert.deepEqual([noDb.allowAiKey, noDb.blockedByCeiling, noDb.reason], [false, true, 'ledger-unavailable']);
  });

  it('paid run control (withPaidRun) bypasses server ceiling & ledger; holistic cost extraction never mixes sources', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const sql = makeLedgerSql(10);
    const paid = await guard.withPaidRun(true, async () => {
      const dec = await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql, now: T0 });
      const settled = await engineGuard.settleEngineAiSpend({ guardDecision: dec, cliResult: { engineMeta: { aiUsage: { costUsd: 0.45, inputTokens: 10000, outputTokens: 2000 } } }, owner: 'cust', repo: 'prod', tier: 'full', sql, now: T0 });
      return { dec, settled };
    });
    assert.deepEqual([paid.dec.allowAiKey, paid.dec.guarded, paid.settled.recorded, sql.queries.length], [true, false, false, 0]);
    assert.equal((await guard.withPaidRun(false, () => engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql, now: T0 }))).allowAiKey, false);

    // Holistic extraction: module-level costUsd without tokens MUST NOT mix with engineMeta tokens.
    const modOnly = engineGuard.extractEngineAiCost({
      modules: [{ name: 'aiReview', costUsd: 0.1 }, { name: 'fakeFixDetector', costUsd: 0.2 }, { name: 'syntax', costUsd: Number.NaN }],
      engineMeta: { aiUsage: { costUsd: 0.9, inputTokens: 9999, outputTokens: 8888, models: ['claude-sonnet-5'] } },
    });
    assert.deepEqual([modOnly.costUsd, modOnly.inputTokens, modOnly.outputTokens], [0.3, 0, 0]);
    const metaUsage = engineGuard.extractEngineAiCost({ modules: [{ name: 'aiReview', status: 'passed' }], engineMeta: { aiUsage: { costUsd: 0.042, inputTokens: 4000, outputTokens: 1200, models: ['claude-haiku-4-5'] } } });
    assert.deepEqual([metaUsage.costUsd, metaUsage.inputTokens, metaUsage.outputTokens, metaUsage.models], [0.042, 4000, 1200, ['claude-haiku-4-5']]);
  });

  it('releases reservation on crash/0-spend and never throws on settlement error', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0.06';
    const sql = makeLedgerSql(0);
    const dec1 = await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql, now: T0, estimateUsd: 0.05 });
    assert.equal((await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql, now: T0, estimateUsd: 0.05 })).allowAiKey, false);
    assert.equal((await engineGuard.settleEngineAiSpend({ guardDecision: dec1, cliResult: null, owner: 'o', repo: 'r', tier: 'full', sql, now: T0, releaseReason: 'engine-failed' })).released, true);
    const dec2 = await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql, now: T0, estimateUsd: 0.05 });
    assert.equal(dec2.allowAiKey, true);
    const failSettle = await engineGuard.settleEngineAiSpend({ guardDecision: dec2, cliResult: { engineMeta: { aiUsage: { costUsd: 0.02 } } }, owner: 'o', repo: 'r', tier: 'full', sql, now: T0, settleReservation: async () => { throw new Error('db timeout'); } });
    assert.deepEqual([failSettle.reason, failSettle.recorded], ['settlement-failed', false]);
  });
});

describe('[GT-F.104] REAL runFullEngine + scan-engine-dispatch.ts live proofs', () => {
  const BASE = { owner: 'acme', repo: 'demo', files: SAMPLE_FILES.map((f) => f.path), fileContents: SAMPLE_FILES };
  const loadDispatch = (runFullEngineInChild) => loadTsTree('app/lib/scan-engine-dispatch.ts', { './cli-engine-runner': { runFullEngineInChild, HOSTED_UNSAFE_MODULES: [] } });

  it('REAL runFullEngine (under ceiling): intercepted Anthropic 200 populates engineMeta.aiUsage and books exact server:gatetest row', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key';
    neonState.sql = makeLedgerSql(1);
    let anthropicCalls = 0;
    mock.method(https, 'request', (_opts, cb) => {
      anthropicCalls += 1;
      const req = new EventEmitter();
      req.setTimeout = () => {}; req.write = () => {}; req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter(); res.statusCode = 200; cb(res);
        res.emit('data', Buffer.from(JSON.stringify({
          model: 'claude-haiku-4-5',
          content: [{ type: 'text', text: '{"issues":[],"summary":"clean"}' }],
          usage: { input_tokens: 4000, output_tokens: 1200 },
        })));
        res.emit('end');
      };
      return req;
    });

    const seenAllow = [];
    const dispatch = loadDispatch(async (opts) => { seenAllow.push(opts.allowAiKey); return runFullEngine({ ...opts, diffScope: { base: 'main', changed: ['src/index.js'] } }); });
    const res = await dispatch.runEngineForTier({ ...BASE, tier: 'full', modules: ['aiReview'] });
    assert.deepEqual(seenAllow, [true]);
    assert.equal(anthropicCalls, 1, 'real aiReview module executed one HTTPS Anthropic call');
    assert.ok(res.engineMeta.aiUsage && res.engineMeta.aiUsage.costUsd > 0, 'real runFullEngine emitted non-zero engineMeta.aiUsage');
    assert.deepEqual([res.engineMeta.aiUsage.inputTokens, res.engineMeta.aiUsage.outputTokens, res.engineMeta.aiUsage.calls], [4000, 1200, 1]);
    const inserts = neonState.sql.usageInserts();
    assert.equal(inserts.length, 1, 'settled exact real AI usage into usage_events');
    assert.ok(inserts[0].values.includes(guard.SERVER_ACCOUNT_KEY));
    assert.ok(inserts[0].values.includes(4000) && inserts[0].values.includes(1200));
    assert.ok(inserts[0].values.includes(res.engineMeta.aiUsage.costUsd));
  });

  it('REAL runFullEngine (at ceiling): withholds AI key, rewrites real AI module envelopes + findings + streamed onModuleEnd vendor-neutrally', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
    delete process.env.ANTHROPIC_API_KEY;
    neonState.sql = makeLedgerSql(10);
    const seenAllow = []; const streamed = [];
    const dispatch = loadDispatch(async (opts) => { seenAllow.push(opts.allowAiKey); return runFullEngine(opts); });
    const res = await dispatch.runEngineForTier({ ...BASE, tier: 'full', modules: ['syntax', 'aiReview', 'architectureDrift', 'intentVerification'], onModuleEnd: (m) => streamed.push(m) });

    assert.deepEqual(seenAllow, [false]);
    assert.equal(res.modules.find((m) => m.name === 'syntax').status, 'passed', 'deterministic module still runs');
    for (const name of ['aiReview', 'architectureDrift', 'intentVerification']) {
      const m = res.modules.find((x) => x.name === name);
      assert.equal(m.status, 'skipped', `${name} must be skipped, not passed`);
      assert.match(m.skipped, /not checked: daily AI budget reached/i, name);
      assert.equal(m.skipReason, 'ai-unavailable', name);
      assert.equal(m.notChecked, m.skipped, name);
      const s = streamed.find((x) => x.name === name);
      assert.equal(s.status, 'skipped', `streamed ${name} must be annotated`);
      assert.equal(s.skipped, m.skipped);
    }
    const serialized = JSON.stringify({ modules: res.modules, findings: res.findings, streamed });
    assert.doesNotMatch(serialized, /ANTHROPIC_API_KEY|anthropic|claude/i, 'zero vendor/key leaks in modules, findings, or streamed events');
    assert.deepEqual([res.engineMeta.aiSpendGuard.allowed, res.engineMeta.aiSpendGuard.reason], [false, 'daily-budget-reached']);
    assert.match(notCheckedSentence(res), /`aiReview`/);
    assert.equal(neonState.sql.usageInserts().length, 0);
  });

  it('module-scoped non-AI scan (modules: [secrets]) skips spend guard both under and at ceiling; child crash releases reservation', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '0.06';
    process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
    for (const spent of [0, 0.06]) {
      neonState.sql = makeLedgerSql(spent);
      const seenAllow = [];
      const dispatch = loadDispatch(async (opts) => { seenAllow.push(opts.allowAiKey); return { modules: [{ name: 'secrets', status: 'passed', checks: 1, issues: 0, duration: 2 }], totalIssues: 0, duration: 2, engine: 'cli', engineMeta: { gateStatus: 'PASSED' } }; });
      const res = await dispatch.runEngineForTier({ ...BASE, tier: 'full', modules: ['secrets'] });
      assert.deepEqual([seenAllow, res.engineMeta.aiSpendGuard, neonState.sql.queries.length], [[false], undefined, 0]);
    }

    neonState.sql = makeLedgerSql(0);
    const dispatchCrash = loadDispatch(async () => { const err = new Error('boom'); err.engineReason = 'engine:crashed'; throw err; });
    const crashed = await dispatchCrash.runEngineForTier({ ...BASE, tier: 'full' });
    assert.deepEqual([crashed.engineMeta.gateStatus, crashed.engineMeta.engineReason], ['NOT_CHECKED', 'engine:crashed']);
    assert.equal((await engineGuard.decideEngineAiKeyAccess({ tier: 'full', sql: neonState.sql, now: T0 })).allowAiKey, true, 'reservation released in finally');
  });
});
