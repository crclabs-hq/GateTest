// =============================================================================
// USAGE LEDGER AND SPEND GUARD ON A REAL POSTGRES (ADR-003 stage 3b)
// =============================================================================
// The ledger no longer creates usage_events. On an empty database every
// reader is "not checked" (schema_not_checked) and creates nothing; the spend
// guard refuses with ledger-unavailable, never "zero spent". After the runner
// builds the schema the same code records, deduplicates and reads usage.
// No PostgreSQL 16+: the suite says NOT CHECKED (GATETEST_REQUIRE_PG=1 fails it).
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const ROOT = path.resolve(__dirname, '..', '..');
const { runMigrations } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'runner'));
const { fromUrl } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'adapter'));
const gate = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'require-schema'));
const ledger = require(path.join(ROOT, 'website', 'app', 'lib', 'usage-ledger.js'));
const guard = require(path.join(ROOT, 'website', 'app', 'lib', 'server-spend-guard.js'));

const pg = startLocalPg();
const skip = pg.available ? false : `NOT CHECKED: ${pg.reason}`;
if (skip) process.stdout.write(`# usage-ledger-pg: ${skip}\n`);

describe('usage ledger and spend guard on a real PostgreSQL', { skip }, () => {
  const sql = pg.available ? pg.sql : null;
  const NOW = new Date();
  let savedBudget;

  before(() => { savedBudget = process.env.GATETEST_DAILY_API_BUDGET_USD; process.env.GATETEST_DAILY_API_BUDGET_USD = '10'; });
  after(() => {
    gate.useAdapterForTests(null);
    if (savedBudget === undefined) delete process.env.GATETEST_DAILY_API_BUDGET_USD; else process.env.GATETEST_DAILY_API_BUDGET_USD = savedBudget;
    if (pg.available) pg.stop();
  });

  it('empty database: every reader is not checked, the guard refuses, nothing is created', async () => {
    gate.useAdapterForTests(fromUrl(pg.url));
    await assert.rejects(() => ledger.ensureSchema(sql), (e) => e.code === 'schema_not_checked');
    await assert.rejects(() => ledger.recordUsage(sql, { accountKey: 'k', surface: 'api' }), (e) => e.code === 'schema_not_checked');
    await assert.rejects(() => ledger.summarizeUsage(sql, 'k', {}), (e) => e.code === 'schema_not_checked');
    const verdict = await guard.checkServerSpend({ sql, now: NOW });
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.reason, 'ledger-unavailable');
    assert.equal((await sql`SELECT to_regclass('public.usage_events') IS NOT NULL AS present`)[0].present, false);
  });

  it('runner-built database: records, deduplicates, reads, and the guard allows under the ceiling', async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), path.join(ROOT, 'website', 'migrations', 'schema'))).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
    await ledger.ensureSchema(sql);
    const event = { accountKey: guard.SERVER_ACCOUNT_KEY, surface: 'api', usdEstimated: 1.5, sourceEventId: 'evt-1' };
    assert.equal((await ledger.recordUsageDetailed(event, { sql })).duplicate, false);
    assert.equal((await ledger.recordUsageDetailed(event, { sql })).duplicate, true);
    const out = await guard.checkServerSpend({ sql, now: new Date(Date.now() + 1000) });
    assert.equal(out.allowed, true);
    assert.equal(out.spentMicros, 1_500_000);
  });
});
