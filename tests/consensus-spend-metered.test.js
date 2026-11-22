/**
 * The Forensic consensus leg calls a second model provider with OUR key
 * (website/app/lib/openai-client.ts). Usage Doctrine Meter 3, rule 9: every
 * server-key call site is metered and capped. These tests drive the real
 * runConsensus (transpiled) with a stubbed transport: no network.
 *
 * Control pairs: leg allowed vs refused for each of cap / ceiling / unpriced
 * model / unreadable ledger; primary booking identical with and without
 * consensus.
 */

'use strict';

const { test, describe, beforeEach, afterEach } = require('node:test');
const schemaLedger = require('./helpers/schema-ledger');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));

function loadConsensus(openAiMock) {
  const file = path.join(WEB, 'app/lib/multi-agent-consensus.ts');
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: file,
  });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const realRequire = m.require.bind(m);
  m.require = (id) => (id === './openai-client' ? openAiMock : realRequire(id));
  m._compile(outputText, file);
  return m.exports;
}

const { createTrackerForTier, usdForModel } = (() => {
  const t = require('../website/app/lib/budget-tracker');
  return { createTrackerForTier: t.createTrackerForTier, usdForModel: (m, i, o) => require('../src/core/budget-tracker').usdFor(m, i, o) };
})();
const { buildConsensusMeter } = require('../website/app/lib/consensus-gate');
const { bookFixSpend, bookExternalSpend, SERVER_ACCOUNT_KEY } = require('../website/app/lib/server-spend-guard');
const budget = require('../website/app/lib/budget-tracker');

const FENCE = '```ts\nconst a = 1;\n```';
const CALL = { systemPrompt: 'sys', userPrompt: 'user prompt', maxTokens: 8192 };
const claudeCall = async () => ({ ok: true, text: FENCE, tokensIn: 10, tokensOut: 5 });

function stubs(response) {
  const calls = [];
  const mock = {
    isOpenAiConfigured: () => true,
    openAiCall: async (opts) => { calls.push(opts); return typeof response === 'function' ? response(opts) : response; },
  };
  return { calls, consensus: loadConsensus(mock) };
}

const okUsage = { ok: true, status: 200, text: FENCE, usage: { promptTokens: 1000, completionTokens: 500 } };
const allowSpend = async () => ({ allowed: true, reason: 'ok' });

beforeEach(() => schemaLedger.at(1));
afterEach(() => { schemaLedger.reset(); delete process.env.GATETEST_DAILY_API_BUDGET_USD; });

describe('consensus second leg: booked on the same per-request tracker', () => {
  test('exact usage is priced from the one table and counts toward the cap', async () => {
    const tracker = createTrackerForTier('nuclear');
    const { consensus, calls } = stubs(okUsage);
    const meter = buildConsensusMeter({ tracker, automatic: false, checkSpend: allowSpend });
    const r = await consensus.runConsensus({ ...CALL, claudeCall, meter });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(r.openaiNotChecked, null);
    const expected = (1000 / 1e6) * 2.5 + (500 / 1e6) * 10;
    assert.ok(Math.abs(tracker.externalUsd - expected) < 1e-12, `externalUsd ${tracker.externalUsd}`);
    assert.strictEqual(tracker.estimatedUsd(), 0, 'primary figures untouched');
    const snap = tracker.snapshot();
    assert.deepStrictEqual(snap.external, [{ provider: 'openai', model: 'gpt-4o', inputTokens: 1000, outputTokens: 500, usd: expected, estimated: false }]);
    assert.strictEqual(snap.inputTokens, 0);
  });

  test('a reply without usage is booked from characters and labelled an estimate', async () => {
    const tracker = createTrackerForTier('nuclear');
    const { consensus } = stubs({ ok: true, status: 200, text: FENCE, usage: { promptTokens: 0, completionTokens: 0 } });
    await consensus.runConsensus({ ...CALL, claudeCall, meter: buildConsensusMeter({ tracker, automatic: false, checkSpend: allowSpend }) });
    const leg = tracker.snapshot().external[0];
    assert.strictEqual(leg.estimated, true);
    assert.strictEqual(leg.inputTokens, Math.ceil(('sys' + 'user prompt').length / 3));
    assert.strictEqual(leg.outputTokens, Math.ceil(FENCE.length / 3));
    assert.ok(leg.usd > 0);
  });

  test('an error that reports no usage books nothing; one that reports usage books it', async () => {
    const tracker = createTrackerForTier('nuclear');
    const none = stubs({ ok: false, status: 500, text: '', usage: { promptTokens: 0, completionTokens: 0 }, rawError: 'boom' });
    await none.consensus.runConsensus({ ...CALL, claudeCall, meter: buildConsensusMeter({ tracker, automatic: false, checkSpend: allowSpend }) });
    assert.strictEqual(tracker.external.length, 0);
    const some = stubs({ ok: false, status: 0, text: '', usage: { promptTokens: 200, completionTokens: 7 }, rawError: 'timeout' });
    await some.consensus.runConsensus({ ...CALL, claudeCall, meter: buildConsensusMeter({ tracker, automatic: false, checkSpend: allowSpend }) });
    assert.strictEqual(tracker.external.length, 1);
    assert.strictEqual(tracker.external[0].inputTokens, 200);
  });

  test('usage that is not a finite non-negative integer is treated as absent and estimated (no throw)', async () => {
    const bad = [{ promptTokens: NaN, completionTokens: 5 }, { promptTokens: -5, completionTokens: 5 }, { promptTokens: 'abc', completionTokens: 5 },
      undefined, { promptTokens: Infinity, completionTokens: 5 }, { promptTokens: 1.5, completionTokens: 5 }];
    for (const usage of bad) {
      const tracker = createTrackerForTier('nuclear');
      const { consensus } = stubs({ ok: true, status: 200, text: FENCE, usage });
      await consensus.runConsensus({ ...CALL, claudeCall, meter: buildConsensusMeter({ tracker, automatic: false, checkSpend: allowSpend }) });
      const leg = tracker.snapshot().external[0];
      assert.ok(leg, `booked for ${String(usage && usage.promptTokens)}`);
      assert.strictEqual(leg.estimated, true);
      assert.strictEqual(leg.inputTokens, Math.ceil(('sys' + 'user prompt').length / 3));
      assert.ok(Number.isFinite(leg.usd) && leg.usd > 0);
    }
  });

  test('a huge but valid count (1e15) is booked as given and aborts the tracker', async () => {
    const tracker = createTrackerForTier('nuclear');
    const { consensus } = stubs({ ok: true, status: 200, text: FENCE, usage: { promptTokens: 1e15, completionTokens: 1 } });
    await consensus.runConsensus({ ...CALL, claudeCall, meter: buildConsensusMeter({ tracker, automatic: false, checkSpend: allowSpend }) });
    const leg = tracker.snapshot().external[0];
    assert.strictEqual(leg.estimated, false);
    assert.strictEqual(leg.inputTokens, 1e15);
    assert.strictEqual(tracker.aborted, true);
  });

  test('a failed call with unusable usage books nothing', async () => {
    const tracker = createTrackerForTier('nuclear');
    const { consensus } = stubs({ ok: false, status: 500, text: '', usage: { promptTokens: NaN, completionTokens: -1 }, rawError: 'x' });
    await consensus.runConsensus({ ...CALL, claudeCall, meter: buildConsensusMeter({ tracker, automatic: false, checkSpend: allowSpend }) });
    assert.strictEqual(tracker.external.length, 0);
  });

  test('external spend pushes the tracker over the shared cap (the next primary call is refused)', () => {
    const tracker = createTrackerForTier('nuclear', { maxUsd: 0.001 });
    tracker.recordExternal({ provider: 'openai', model: 'gpt-4o', inputTokens: 1000, outputTokens: 500 });
    assert.strictEqual(tracker.aborted, true);
    assert.throws(() => tracker.preflight(), (e) => e.code === 'BUDGET_EXCEEDED');
  });

  test('an unpriced model cannot be booked', () => {
    const tracker = createTrackerForTier('nuclear');
    assert.throws(() => tracker.recordExternal({ provider: 'openai', model: 'gpt-9-unknown', inputTokens: 1, outputTokens: 1 }));
  });
});

describe('consensus second leg: refused is "not checked", the primary proceeds', () => {
  async function refused(meter, expectReason) {
    const { consensus, calls } = stubs(okUsage);
    const r = await consensus.runConsensus({ ...CALL, claudeCall, meter });
    assert.strictEqual(calls.length, 0, 'the provider must not be called');
    assert.match(r.openaiNotChecked, expectReason);
    assert.strictEqual(r.agreement, 'single_agent', 'never a full agreement');
    assert.strictEqual(r.mergedFix, 'const a = 1;', 'the primary fix still proceeds');
    assert.match(consensus.renderConsensusReport(r), /not checked/);
  }

  test('request budget cannot cover the leg', async () => {
    const tracker = createTrackerForTier('nuclear', { maxUsd: 0.01 }); // worst case ~$0.08
    await refused(buildConsensusMeter({ tracker, automatic: false, checkSpend: allowSpend }), /^not checked: budget$/);
  });

  test('daily ceiling reached (automatic caller)', async () => {
    const tracker = createTrackerForTier('nuclear');
    const check = async () => ({ allowed: false, reason: 'daily-budget-reached' });
    await refused(buildConsensusMeter({ tracker, automatic: true, checkSpend: check }), /daily AI budget reached/);
  });

  test('ledger unreadable (automatic caller)', async () => {
    const tracker = createTrackerForTier('nuclear');
    const check = async () => ({ allowed: false, reason: 'ledger-unavailable' });
    await refused(buildConsensusMeter({ tracker, automatic: true, checkSpend: check }), /could not be read/);
  });

  test('the real guard: ceiling set but no ledger reachable fails closed, ceiling unset allows', async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
      const closed = buildConsensusMeter({ tracker: createTrackerForTier('nuclear'), automatic: true });
      assert.match((await closed.preflight({ model: 'gpt-4o', ...CALL })).reason, /could not be read/);
      delete process.env.GATETEST_DAILY_API_BUDGET_USD;
      const open = buildConsensusMeter({ tracker: createTrackerForTier('nuclear'), automatic: true });
      assert.strictEqual((await open.preflight({ model: 'gpt-4o', ...CALL })).run, true);
    } finally { if (saved !== undefined) process.env.DATABASE_URL = saved; }
  });

  test('control: the ceiling is not consulted for a paid, non-automatic run', async () => {
    const tracker = createTrackerForTier('nuclear');
    let consulted = 0;
    const meter = buildConsensusMeter({ tracker, automatic: false, checkSpend: async () => { consulted += 1; return { allowed: false, reason: 'daily-budget-reached' }; } });
    const { consensus, calls } = stubs(okUsage);
    await consensus.runConsensus({ ...CALL, claudeCall, meter });
    assert.strictEqual(consulted, 0);
    assert.strictEqual(calls.length, 1);
  });

  test('unpriced model id does not run', async () => {
    const tracker = createTrackerForTier('nuclear');
    const { consensus, calls } = stubs(okUsage);
    const r = await consensus.runConsensus({ ...CALL, claudeCall, openaiModel: 'gpt-9-unknown', meter: buildConsensusMeter({ tracker, automatic: false, checkSpend: allowSpend }) });
    assert.strictEqual(calls.length, 0);
    assert.match(r.openaiNotChecked, /no price/);
  });

  test('no tracker in context, or no meter at all: not run', async () => {
    const a = await stubs(okUsage).consensus.runConsensus({ ...CALL, claudeCall, meter: buildConsensusMeter({ tracker: null, automatic: false, checkSpend: allowSpend }) });
    assert.match(a.openaiNotChecked, /no budget in context/);
    const s = stubs(okUsage);
    const b = await s.consensus.runConsensus({ ...CALL, claudeCall });
    assert.strictEqual(s.calls.length, 0);
    assert.match(b.openai.error, /no budget meter/);
  });
});

describe('BYOK: the second leg is our key, so it is bounded by the tier cap, not waved through', () => {
  test('BYOK tracker has no primary USD ceiling but the leg is still capped and booked as ours', async () => {
    const tracker = createTrackerForTier('nuclear', { byok: true, maxUsd: 0.05 });
    assert.strictEqual(tracker.maxUsd, Infinity);
    assert.strictEqual(tracker.canAffordExternal(0.04), true);
    tracker.recordExternal({ provider: 'openai', model: 'gpt-4o', inputTokens: 4000, outputTokens: 4000 }); // $0.05
    assert.strictEqual(tracker.canAffordExternal(0.01), false, 'second leg refused once the tier cap is spent');
    assert.strictEqual(tracker.byok, true);
    assert.strictEqual(tracker.estimatedUsd(), 0, 'nothing leaks into the customer-key primary figures');
  });

  test('the leg is booked on the server account with isCustomerKey false even when the run is BYOK', async () => {
    const tracker = createTrackerForTier('nuclear', { byok: true });
    tracker.recordExternal({ provider: 'openai', model: 'gpt-4o', inputTokens: 1000, outputTokens: 500 });
    const rows = [];
    const sql = fakeSql(rows);
    const out = await bookExternalSpend({ sql, automatic: true, snap: tracker.snapshot(), run: tracker });
    assert.strictEqual(out.booked, 1);
    assert.strictEqual(rows[0].account_key, SERVER_ACCOUNT_KEY);
    assert.strictEqual(rows[0].key_owner, 'gatetest');
  });
});

function fakeSql(rows) {
  return (strings, ...values) => {
    const text = strings.join('?');
    if (/INSERT INTO usage_events/.test(text)) {
      rows.push({
        suite: values[4], account_key: values[1], ai_calls: values[8], tokens_in: values[9],
        tokens_out: values[10], usd: values[11], key_owner: values[12], model_tier: values[13],
      });
      return Promise.resolve([{ id: rows.length }]);
    }
    return Promise.resolve([]);
  };
}

describe('ledger', () => {
  test('automatic run: written to the server account (counted by the ceiling) and the customer row, provider in suite, booked once', async () => {
    const tracker = createTrackerForTier('nuclear');
    tracker.recordExternal({ provider: 'openai', model: 'gpt-4o', inputTokens: 1000, outputTokens: 500, estimated: true });
    const rows = [];
    const sql = fakeSql(rows);
    const customerEvent = { accountKey: 'em:test', surface: 'hosted-fix', repo: 'o/r', suite: 'nuclear', tier: 'nuclear' };
    const first = await bookExternalSpend({ sql, automatic: true, snap: tracker.snapshot(), run: tracker, customerEvent });
    assert.strictEqual(first.booked, 1);
    const usd = usdForModel('gpt-4o', 1000, 500);
    const server = rows.find((r) => r.account_key === SERVER_ACCOUNT_KEY);
    const customer = rows.find((r) => r.account_key === 'em:test');
    assert.strictEqual(server.suite, '/api/scan/fix:openai');
    assert.ok(Math.abs(server.usd - usd) < 1e-9);
    assert.strictEqual(customer.suite, 'nuclear:openai~est');
    assert.strictEqual(customer.key_owner, 'gatetest');
    assert.strictEqual(customer.model_tier, 'standard', 'priced at or under the cheap model, not labelled deep');
    assert.strictEqual(customer.tokens_in, 1000);
    // The outer catch of the same request books again: nothing is written twice.
    const second = await bookExternalSpend({ sql, automatic: true, snap: tracker.snapshot(), run: tracker, customerEvent });
    assert.strictEqual(second.booked, 0);
    assert.strictEqual(rows.length, 2);
  });

  test('paid, non-automatic run: customer row only, server account untouched', async () => {
    const tracker = createTrackerForTier('nuclear');
    tracker.recordExternal({ provider: 'openai', model: 'gpt-4o', inputTokens: 10, outputTokens: 10 });
    const rows = [];
    await bookExternalSpend({ sql: fakeSql(rows), automatic: false, snap: tracker.snapshot(), run: tracker, customerEvent: { accountKey: 'em:test', surface: 'hosted-fix', suite: 'nuclear' } });
    assert.deepStrictEqual(rows.map((r) => r.account_key), ['em:test']);
  });

  test('a failed server write is retried by the next call, not lost and not double-counted on the customer row', async () => {
    const tracker = createTrackerForTier('nuclear');
    tracker.recordExternal({ provider: 'openai', model: 'gpt-4o', inputTokens: 10, outputTokens: 10 });
    const rows = [];
    let fail = true;
    const sql = (strings, ...values) => {
      if (/INSERT INTO usage_events/.test(strings.join('?')) && values[1] === SERVER_ACCOUNT_KEY && fail) return Promise.reject(new Error('down'));
      return fakeSql(rows)(strings, ...values);
    };
    const ev = { accountKey: 'em:test', surface: 'hosted-fix', suite: 'nuclear' };
    const origWarn = console.warn; console.warn = () => {};
    try {
      assert.strictEqual((await bookExternalSpend({ sql, automatic: true, snap: tracker.snapshot(), run: tracker, customerEvent: ev })).booked, 0);
      fail = false;
      assert.strictEqual((await bookExternalSpend({ sql, automatic: true, snap: tracker.snapshot(), run: tracker, customerEvent: ev })).booked, 1);
    } finally { console.warn = origWarn; }
    assert.strictEqual(rows.filter((r) => r.account_key === 'em:test').length, 1);
  });

  test('control: with consensus off the snapshot and the primary booking are exactly as before', async () => {
    const tracker = createTrackerForTier('nuclear');
    const body = JSON.stringify({ p: 'x'.repeat(300) });
    tracker.record(body, { data: { usage: { input_tokens: 2000, output_tokens: 1000 } } }, 'claude-fable-5');
    const snap = tracker.snapshot();
    assert.ok(!('external' in snap) && !('externalUsd' in snap));
    assert.strictEqual(snap.estimatedUsd, Number(((2000 / 1e6) * 10 + (1000 / 1e6) * 50).toFixed(4)));
    assert.strictEqual((await bookExternalSpend({ automatic: true, snap, run: tracker })).booked, 0);
    const rows = [];
    await bookFixSpend({ sql: fakeSql(rows), automatic: true, snap, model: 'claude-fable-5', run: tracker });
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].tokens_in, 2000);
    assert.strictEqual(rows[0].tokens_out, 1000);
    assert.ok(Math.abs(rows[0].usd - usdForModel('claude-fable-5', 2000, 1000)) < 1e-9);
  });
});

describe('price table', () => {
  test('gpt-4o has a row in both twins, and an unlisted id has none', () => {
    const engine = require('../src/core/budget-tracker');
    assert.deepStrictEqual(budget.MODEL_PRICING['gpt-4o'], { input: 2.5, output: 10 });
    assert.deepStrictEqual(engine.MODEL_PRICING['gpt-4o'], budget.MODEL_PRICING['gpt-4o']);
    assert.strictEqual(budget.hasKnownPrice('gpt-9-unknown'), false);
    assert.strictEqual(engine.hasKnownPrice('gpt-4o'), true);
  });

  test('the route wires the meter into the consensus call and books the leg at both exits', () => {
    const src = fs.readFileSync(path.join(WEB, 'app/api/scan/fix/route.ts'), 'utf8');
    assert.match(src, /meter: buildConsensusMeter\(\{ tracker: getCurrentTracker\(\), automatic \}\)/);
    assert.strictEqual((src.match(/await bookExternalSpend\(/g) || []).length, 2);
    assert.doesNotMatch(src, /OpenAI-side\s+\*?\s*spend is NOT wired/);
  });
});
