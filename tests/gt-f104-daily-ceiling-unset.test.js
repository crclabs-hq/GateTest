'use strict';

/** GT-F.104 / D-C (2026-12-07): a blank daily ceiling is NOT CHECKED, never unlimited. */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
require('../src/core/guarded-fetch');
const ledger = require('./helpers/schema-ledger');
const { loadRoute } = require('./helpers/route-harness');
const guard = require('../website/app/lib/server-spend-guard');

const ENV_KEYS = ['GATETEST_DAILY_API_BUDGET_USD', 'DATABASE_URL', 'ANTHROPIC_API_KEY'];
let saved;
let savedFetch;
beforeEach(() => {
  ledger.at(1);
  savedFetch = globalThis.fetch;
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
});
afterEach(() => {
  ledger.reset();
  globalThis.fetch = savedFetch;
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

/** A ledger double that reads $0 spent and records inserts. */
function withLedger() {
  const rows = [];
  const sql = (strings, ...values) => {
    const text = (typeof strings === 'string' ? strings : strings.join('?')).replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO usage_events/i.test(text)) { rows.push(values); return Promise.resolve([{ id: rows.length }]); }
    return Promise.resolve([]);
  };
  sql.query = (text) => sql(String(text));
  sql.rows = rows;
  return sql;
}

describe('daily ceiling: blank is NOT CHECKED, never unlimited (D-C)', () => {
  it('unset and blank refuse with ceiling-unset and a described not-checked code', async () => {
    delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    for (const v of [undefined, '', '   ']) {
      if (v === undefined) delete process.env.GATETEST_DAILY_API_BUDGET_USD; else process.env.GATETEST_DAILY_API_BUDGET_USD = v;
      const out = await guard.checkServerSpend({ sql: withLedger() });
      assert.equal(out.allowed, false);
      assert.equal(out.reason, 'ceiling-unset');
      assert.equal(guard.describeNotChecked(out).code, 'budget_ceiling_unset');
    }
  });
  it('zero and negative stay fail-closed as misconfigured', async () => {
    for (const v of ['0', '-3', 'abc']) {
      process.env.GATETEST_DAILY_API_BUDGET_USD = v;
      assert.equal((await guard.checkServerSpend({ sql: withLedger() })).reason, 'misconfigured');
    }
  });
  it('control: the decided $10 allows under it, and an unreadable ledger is not checked', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    assert.equal((await guard.checkServerSpend({ sql: withLedger() })).allowed, true);
    delete process.env.DATABASE_URL;
    assert.equal((await guard.checkServerSpend({})).reason, 'ledger-unavailable');
  });
  it('a reservation with no ceiling is refused and writes nothing; a customer key is never counted either way', async () => {
    delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    const sql = withLedger();
    const r = await guard.reserveSpend({ sql, route: '/x', model: 'claude-sonnet-5', estimatedInputTokens: 1, estimatedOutputTokens: 1 });
    assert.equal(r.allowed, false);
    assert.equal(r.reason, 'ceiling-unset');
    const byok = await guard.reserveSpend({ sql, route: '/x', isCustomerKey: true });
    assert.equal(byok.allowed, true);
    assert.equal(sql.rows.length, 0);
  });

  it('settleServerSpend does not write on synthetic unreserved not-configured objects; active reservations still settle (control pair)', async () => {
    const sql = withLedger();
    const unreserved = await guard.settleServerSpend(
      { reserved: false, reason: 'not-configured' },
      { sql, route: '/api/chat', model: 'claude-sonnet-5', actualCostUsd: 0.25 },
    );
    assert.deepEqual(unreserved, { settled: false, recorded: false, reason: 'not-configured' });
    assert.equal(sql.rows.length, 0, 'dead not-configured branch must not insert ledger rows');

    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const res = await guard.reserveServerSpend({ sql, route: '/api/chat', estimatedCostUsd: 0.25 });
    assert.equal(res.reserved, true);
    const settled = await guard.settleServerSpend(res, { sql, route: '/api/chat', actualCostUsd: 0.1 });
    assert.equal(settled.settled, true);
    assert.equal(sql.rows.length, 1);

    delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    let called = false;
    const refused = await guard.withReservedSpend(
      { sql, route: '/api/chat', estimatedCostUsd: 0.1, extractUsage: () => ({ actualCostUsd: 0.1 }) },
      async () => { called = true; return 'nope'; },
    );
    assert.equal(called, false);
    assert.equal(refused.allowed, false);
    assert.equal(refused.reservation.reason, 'ceiling-unset');
    assert.equal(sql.rows.length, 1);

    const byokRun = await guard.withReservedSpend(
      { sql, route: '/api/chat', isCustomerKey: true, extractUsage: () => ({ actualCostUsd: 0.1 }) },
      async () => 'byok-ok',
    );
    assert.equal(byokRun.allowed, true);
    assert.equal(byokRun.result, 'byok-ok');
    assert.equal(byokRun.settlement, null);
    assert.equal(sql.rows.length, 1);
  });
});

describe('honest spend-guard refusal copy on /api/scan/guidance and /api/scan/server-fix (GT-F.104)', () => {
  const VENDOR_OR_INTERNAL_RE = /anthropic|claude|GATETEST_DAILY_API_BUDGET_USD|postgres|neon/i;

  function loadGuidance(spendGuardMock) {
    const mocks = {
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => true },
      '@/app/lib/db': { getDb: () => null },
    };
    if (spendGuardMock) mocks['@/app/lib/server-spend-guard'] = spendGuardMock;
    return loadRoute('website/app/api/scan/guidance/route.ts', mocks).POST;
  }

  function loadServerFix(spendCheckImpl) {
    return loadRoute('website/app/api/scan/server-fix/route.ts', {
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => true },
      '@/app/lib/server-spend-guard': {
        checkServerSpend: spendCheckImpl,
        recordServerSpend: async () => ({ recorded: true }),
      },
    }).POST;
  }

  const guidanceReq = () => ({
    json: async () => ({ issues: [{ module: 'security', detail: 'custom unmatched guidance issue' }] }),
    headers: new Headers(),
    url: 'http://localhost/api/scan/guidance',
  });

  const serverFixReq = () => ({
    json: async () => ({ hostname: 'app.example.com', tier: 'nuclear', modules: [{ name: 'headers', status: 'error', details: ['Missing HSTS'] }] }),
    headers: new Headers(),
    url: 'http://localhost/api/scan/server-fix',
  });

  it('/api/scan/guidance distinguishes daily-budget-reached from unconfigured/misconfigured/unreadable spend guard', async () => {
    let fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls += 1; throw new Error('unexpected outbound call'); };

    // Positive control: daily-budget-reached still returns ai_budget_paused and daily budget reached wording.
    const reachedPost = loadGuidance({
      checkServerSpend: async () => ({ allowed: false, spentMicros: 10_000_000, ceilingMicros: 10_000_000, reason: 'daily-budget-reached' }),
      recordServerSpend: async () => ({ recorded: false }),
    });
    const reachedRes = await reachedPost(guidanceReq());
    const reachedBody = await reachedRes.json();
    assert.equal(reachedRes.status, 503);
    assert.equal(reachedBody.code, 'ai_budget_paused');
    assert.equal(reachedBody.reason, 'daily-budget-reached');
    assert.match(reachedBody.error, /daily budget reached/i);

    // Negative controls: fail-closed config / ledger errors never claim daily budget reached or ai_budget_paused.
    const cases = [
      ['ceiling-unset', 'server_error', /not configured/i],
      ['misconfigured', 'server_error', /misconfigured/i],
      ['ledger-unavailable', 'database_unavailable', /could not be read/i],
      ['unexpected-guard-failure', 'server_error', /could not be verified/i],
    ];
    for (const [reason, expectedCode, expectedPattern] of cases) {
      const post = loadGuidance({
        checkServerSpend: async () => ({ allowed: false, spentMicros: 0, ceilingMicros: null, reason }),
        recordServerSpend: async () => ({ recorded: false }),
      });
      const res = await post(guidanceReq());
      const body = await res.json();
      assert.equal(res.status, 503, reason);
      assert.equal(body.code, expectedCode, reason);
      assert.notEqual(body.code, 'ai_budget_paused', reason);
      assert.equal(body.reason, reason, reason);
      assert.doesNotMatch(body.error, /daily budget reached/i, reason);
      assert.match(body.error, expectedPattern, reason);
      assert.doesNotMatch(body.error, VENDOR_OR_INTERNAL_RE, reason);
    }

    // Real unmocked server-spend-guard through /api/scan/guidance: unset ceiling & unreadable ledger.
    delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    delete process.env.DATABASE_URL;
    const realPost = loadGuidance(null);
    const unsetRes = await realPost(guidanceReq());
    const unsetBody = await unsetRes.json();
    assert.equal(unsetRes.status, 503);
    assert.equal(unsetBody.reason, 'ceiling-unset');
    assert.equal(unsetBody.code, 'server_error');
    assert.doesNotMatch(unsetBody.error, /daily budget reached/i);

    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    const noDbRes = await realPost(guidanceReq());
    const noDbBody = await noDbRes.json();
    assert.equal(noDbRes.status, 503);
    assert.equal(noDbBody.reason, 'ledger-unavailable');
    assert.equal(noDbBody.code, 'database_unavailable');
    assert.doesNotMatch(noDbBody.error, /daily budget reached/i);
    assert.equal(fetchCalls, 0);
  });

  it('/api/scan/server-fix Forensic branch distinguishes daily-budget-reached from spend-guard unavailable states', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-test-key';
    let fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls += 1; throw new Error('unexpected outbound call'); };

    const reachedPost = loadServerFix(async () => ({ allowed: false, spentMicros: 10_000_000, ceilingMicros: 10_000_000, reason: 'daily-budget-reached' }));
    const reachedRes = await reachedPost(serverFixReq());
    const reachedBody = await reachedRes.json();
    assert.equal(reachedRes.status, 503);
    assert.equal(reachedBody.reason, 'daily-budget-reached');
    assert.match(reachedBody.error, /daily budget reached/i);

    const cases = [
      ['ceiling-unset', /not configured/i],
      ['misconfigured', /misconfigured/i],
      ['ledger-unavailable', /could not be read/i],
      ['unexpected-guard-failure', /could not be verified/i],
    ];
    for (const [reason, expectedPattern] of cases) {
      const post = loadServerFix(async () => ({ allowed: false, spentMicros: 0, ceilingMicros: null, reason }));
      const res = await post(serverFixReq());
      const body = await res.json();
      assert.equal(res.status, 503, reason);
      assert.equal(body.reason, reason, reason);
      assert.doesNotMatch(body.error, /daily budget reached/i, reason);
      assert.match(body.error, expectedPattern, reason);
      assert.doesNotMatch(body.error, VENDOR_OR_INTERNAL_RE, reason);
    }
    assert.equal(fetchCalls, 0);
  });

  it('engine-spend-guard checkSpend path persists actualCostUsd via recordServerSpend without relying on not-configured settle', async () => {
    const { decideEngineAiKeyAccess, settleEngineAiSpend } = require('../website/app/lib/engine-spend-guard');
    const inserted = [];
    const fakeSql = async (strings, ...values) => {
      const q = strings.join('?');
      if (/INSERT INTO usage_events/i.test(q)) {
        inserted.push(values);
        return [{ id: 9001 }];
      }
      return [];
    };
    const decision = await decideEngineAiKeyAccess({
      tier: 'full',
      paidRun: false,
      checkSpend: async () => ({ allowed: true, reason: 'ok' }),
    });
    assert.equal(decision.guarded, true);
    assert.equal(decision.reservation, null);
    const settled = await settleEngineAiSpend({
      guardDecision: decision,
      cliResult: { modules: [{ name: 'aiReview', costUsd: 0.42, inputTokens: 0, outputTokens: 0, model: 'claude-sonnet-5' }] },
      paidRun: false,
      sql: fakeSql,
      route: 'scan/engine-test',
      owner: 'acme',
      repo: 'app',
    });
    assert.equal(settled.recorded, true);
    assert.equal(settled.id, 9001);
    assert.equal(settled.costUsd, 0.42);
    assert.equal(inserted.length, 1);
    assert.ok(inserted[0].includes(0.42), `expected 0.42 in inserted values: ${JSON.stringify(inserted[0])}`);
  });
});
