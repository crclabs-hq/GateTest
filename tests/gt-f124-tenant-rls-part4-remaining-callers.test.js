'use strict';

/** GT-F.124 Part 4 control-pair unit tests for scan-cost-meter, ops-app/spend, and support/account. */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const schemaLedger = require('./helpers/schema-ledger');
const { TENANT_SCOPE_REQUIRED, TenantScopeError } = require('../website/app/lib/tenant-rls');
const Meter = require('../website/app/lib/scan-cost-meter');
const { buildSpend } = require('../website/app/lib/ops-app/spend');
const { SERVER_ACCOUNT_KEY } = require('../website/app/lib/server-spend-guard');
const { ownAccountFacts } = require('../website/app/lib/support/account');
const { verifyTransactionTenantScoping } = require('../src/core/db-rls-verifier');

const ROOT = path.resolve(__dirname, '..');
const NOW = new Date('2026-12-08T12:00:00.000Z');
const isScopeErr = (err) => err instanceof TenantScopeError && err.code === TENANT_SCOPE_REQUIRED;

function makeTxSql(answer = () => []) {
  const recorded = [];
  let txCount = 0;
  let rawCount = 0;
  let lastTxOpts;
  const build = (strings, ...values) => ({
    text: strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? `$${idx + 1}` : ''), ''),
    values,
  });
  const sql = (strings, ...values) => {
    rawCount += 1;
    const q = build(strings, ...values);
    recorded.push({ ...q, inTx: false });
    return Promise.resolve(answer(q.text, q.values));
  };
  sql.transaction = async (queriesOrFn, opts) => {
    txCount += 1;
    lastTxOpts = opts;
    const queries = typeof queriesOrFn === 'function' ? queriesOrFn(build) : queriesOrFn;
    return queries.map((q) => { recorded.push({ ...q, inTx: true }); return answer(q.text, q.values); });
  };
  return { sql, recorded, stats: () => ({ txCount, rawCount, lastTxOpts }) };
}

function makeBareSql() {
  let called = 0;
  const sql = () => { called += 1; return Promise.resolve([]); };
  return { sql, called: () => called };
}

function assertStrictSetConfig(q, expectedTenant) {
  assert.equal(q.inTx, true);
  assert.deepEqual(q.values, [expectedTenant, 'strict']);
  assert.match(q.text, /set_config\('app\.tenant_id',\s*\$1,\s*true\)/);
  assert.match(q.text, /set_config\('app\.rls_enforce',\s*\$2,\s*true\)/);
  const audit = verifyTransactionTenantScoping(q.text);
  assert.equal(audit.status, 'passed');
  assert.equal(audit.scopedStatements, 1);
  assert.deepEqual(audit.violations, []);
}

describe('GT-F.124 Part 4: scan-cost-meter tenant RLS controls', () => {
  beforeEach(() => schemaLedger.at(Meter.SCAN_COST_SCHEMA_VERSION));
  afterEach(() => schemaLedger.reset());

  it('positive control: recordScanCost & scoped queryScanCostByTier run in strict RLS transactions', async () => {
    const { sql, recorded, stats } = makeTxSql((text) => {
      if (text.includes('INSERT INTO usage_events')) return [{ id: 41 }];
      if (text.includes('FROM usage_events')) return [{ tier: 'pro', scan_count: 1, total_cpu_seconds: 1.5, avg_cpu_seconds: 1.5, avg_wall_ms: 400, p95_wall_ms: 400, max_wall_ms: 400, total_bytes_read: 4096, total_ai_cost_usd: 0.05 }];
      return [];
    });
    const rec = await Meter.recordScanCost(sql, { accountKey: '  Alice@Acme.Test ', scanId: 's1', tier: 'pro', cpuSeconds: 1.5, wallMs: 400, bytesRead: 4096, aiCostUsd: 0.05 }, { requireRls: true });
    assert.equal(rec.id, 41);
    assert.equal(stats().txCount, 1);
    assertStrictSetConfig(recorded[0], 'alice@acme.test');

    const res = await Meter.queryScanCostByTier(sql, { accountKey: 'Alice@Acme.Test', sinceDays: 7, now: NOW, requireRls: true });
    assert.equal(res.status, 'checked');
    assert.equal(res.byTier.pro.scanCount, 1);
    assert.equal(stats().txCount, 2);
    assert.deepEqual(stats().lastTxOpts, { readOnly: true });
    assertStrictSetConfig(recorded[2], 'alice@acme.test');
    assert.match(recorded[3].text, /LOWER\(account_key\)\s*=\s*\$1/);
    assert.equal(recorded[3].values[0], 'alice@acme.test');

    // Empty RETURNING is reported honestly as id: null (duplicate only when sourceEventId set).
    const emptyTx = makeTxSql(() => []);
    const dup = await Meter.recordScanCost(emptyTx.sql, { accountKey: 'alice@acme.test', tier: 'pro', sourceEventId: 'evt-1' }, { requireRls: true });
    assert.deepEqual([dup.id, dup.duplicate], [null, true]);
    const noSrc = await Meter.recordScanCost(emptyTx.sql, { accountKey: 'alice@acme.test', tier: 'pro' }, { requireRls: true });
    assert.deepEqual([noSrc.id, noSrc.duplicate], [null, false]);

    const bothMatch = await Meter.queryScanCostByTier(sql, { tenantId: 'Alice@Acme.Test', accountKey: ' alice@acme.test ', sinceDays: 7, now: NOW, requireRls: true });
    assert.equal(bothMatch.status, 'checked');
    const bound = Meter.bindLedger({ redactRepo: () => 'acme/demo' });
    await assert.rejects(() => bound.recordScanCost(makeBareSql().sql, { accountKey: 'alice@acme.test', tier: 'pro' }, { requireRls: true }), isScopeErr);

    // Unscoped admin/global summary path remains intact when no tenantId/accountKey/requireRls is given.
    const admin = makeTxSql(() => []);
    const globalOut = await Meter.queryScanCostByTier(admin.sql, { sinceDays: 7, now: NOW });
    assert.equal(globalOut.status, 'checked');
    assert.equal(admin.stats().txCount, 0);
    assert.equal(admin.stats().rawCount, 1);
  });

  it('negative control: fails closed with TenantScopeError on invalid tenant or missing .transaction()', async () => {
    const { sql } = makeTxSql();
    const bare = makeBareSql();
    for (const badKey of [undefined, null, '', '   ', 'alice\n@acme.test']) {
      await assert.rejects(() => Meter.recordScanCost(sql, { accountKey: badKey, tier: 'pro' }), isScopeErr);
      await assert.rejects(() => Meter.queryScanCostByTier(sql, { tenantId: badKey }), isScopeErr);
      await assert.rejects(() => Meter.queryScanCostByTier(sql, { accountKey: badKey }), isScopeErr);
    }
    await assert.rejects(() => Meter.queryScanCostByTier(sql, { tenantId: 'a', accountKey: 'b' }), isScopeErr);
    await assert.rejects(() => Meter.queryScanCostByTier(sql, { requireRls: true }), isScopeErr);
    await assert.rejects(() => Meter.recordScanCost(bare.sql, { accountKey: 'alice@acme.test', tier: 'pro' }, { requireRls: true }), isScopeErr);
    await assert.rejects(() => Meter.queryScanCostByTier(bare.sql, { tenantId: 'alice@acme.test', requireRls: true }), isScopeErr);
    assert.equal(bare.called(), 0);
  });
});

describe('GT-F.124 Part 4: ops-app/spend & support/account tenant RLS controls', () => {
  const prevBudget = process.env.GATETEST_DAILY_API_BUDGET_USD;
  beforeEach(() => { schemaLedger.at(1); delete process.env.GATETEST_DAILY_API_BUDGET_USD; });
  afterEach(() => {
    schemaLedger.reset();
    if (prevBudget === undefined) delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    else process.env.GATETEST_DAILY_API_BUDGET_USD = prevBudget;
  });

  it('ops-app/spend scopes breakdown to SERVER_ACCOUNT_KEY read-only and fails closed on bare sql with requireRls', async () => {
    const { sql, recorded, stats } = makeTxSql((text) => (text.includes('COALESCE(suite')
      ? [{ meter: 'chat', model_tier: 'deep', usd: 2.5 }, { meter: 'watches-tick', model_tier: 'standard', usd: 0.75 }]
      : []));
    const out = await buildSpend({ sql, env: { GATETEST_SUPPORT_DEEP_DAILY_USD: '5' }, now: NOW, requireRls: true });
    assert.deepEqual(out.deep, { usd: 2.5, capUsd: 5 });
    assert.deepEqual(out.byMeter, [{ meter: 'chat', usd: 2.5 }, { meter: 'watches-tick', usd: 0.75 }]);
    assert.equal(stats().txCount, 1);
    assert.deepEqual(stats().lastTxOpts, { readOnly: true });
    assertStrictSetConfig(recorded[0], SERVER_ACCOUNT_KEY);
    assert.match(recorded[1].text, /LOWER\(account_key\)\s*=\s*\$1/);

    const bare = makeBareSql();
    await assert.rejects(() => buildSpend({ sql: bare.sql, env: {}, now: NOW, requireRls: true }), isScopeErr);
    await assert.rejects(() => buildSpend({ sql: bare.sql, env: {}, now: NOW }, { requireRls: true }), isScopeErr);
    assert.equal(bare.called(), 0);
  });

  it('support/account batches both scans queries in one read-only RLS transaction and fails closed on invalid inputs', async () => {
    const { sql, recorded, stats } = makeTxSql((text) => {
      if (text.includes('COUNT(*)::int AS n FROM scans')) return [{ n: 1 }];
      if (text.includes('FROM scans')) return [{ tier: 'full', status: 'completed', score: 90, repo_url: 'https://github.com/alice/app', created_at: NOW, results: null }];
      if (text.includes('FROM continuous_subscriptions')) return [];
      return [];
    });
    const out = await ownAccountFacts(sql, '  Alice@Acme.Test ', { requireRls: true });
    assert.equal(out.email, 'alice@acme.test');
    assert.equal(stats().txCount, 1);
    assert.deepEqual(stats().lastTxOpts, { readOnly: true });
    assertStrictSetConfig(recorded[0], 'alice@acme.test');
    assert.equal(recorded.filter((q) => q.inTx && q.text.includes('FROM scans')).length, 2);
    assert.equal(recorded.some((q) => !q.inTx && q.text.includes('FROM continuous_subscriptions')), true);
    assert.ok(out.facts.some((f) => f.id === 'own.scan_count' && /1 hosted scan/.test(f.text)));

    const bare = makeBareSql();
    for (const bad of ['', '   ', null, undefined, 'no-at-sign', 'alice\n@acme.test', `${'a'.repeat(321)}@acme.test`]) {
      await assert.rejects(() => ownAccountFacts(sql, bad), isScopeErr);
    }
    await assert.rejects(() => ownAccountFacts(bare.sql, 'alice@acme.test', { requireRls: true }), isScopeErr);
    assert.equal(bare.called(), 0);
  });

  it('static invariant: all 3 callers wire tenant-rls and never issue session-level SET or set_config(..., false)', () => {
    for (const rel of ['website/app/lib/scan-cost-meter.js', 'website/app/lib/ops-app/spend.js', 'website/app/lib/support/account.js']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /tenant-rls/, `${rel} must import tenant-rls`);
      assert.match(src, /\bwithTenant(?:Transaction|Query)\(/, `${rel} must use tenant-rls`);
      assert.doesNotMatch(src, /set_config\([^)]*false/i, `${rel} must not use session-level set_config`);
      assert.doesNotMatch(src, /\bSET\s+(?:SESSION\s+)?app\.tenant_id/i, `${rel} must not use session-level SET`);
    }
  });
});
