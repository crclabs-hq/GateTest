'use strict';

/**
 * GT-F.124 Part 4 real PostgreSQL 16 proof for scan-cost-meter.js,
 * ops-app/spend.js, and support/account.js under a non-superuser NOBYPASSRLS
 * role with role-level `app.rls_enforce = 'strict'` and poolMax=1 PID reuse.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');
const { createSql, closePools } = require('../../website/app/lib/db-driver');
const Meter = require('../../website/app/lib/scan-cost-meter');
const { buildSpend } = require('../../website/app/lib/ops-app/spend');
const { SERVER_ACCOUNT_KEY } = require('../../website/app/lib/server-spend-guard');
const { ownAccountFacts } = require('../../website/app/lib/support/account');

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
const NOW = new Date('2026-12-08T12:00:00.000Z');
const TENANT_A = 'tenant-a@acme.test';
const TENANT_B = 'tenant-b@other.test';

const pg = startLocalPg();
const pgRequired = process.env.GATETEST_REQUIRE_PG === '1';
const pgSuite = pg.available
  ? describe
  : (name) => describe(name, () => {
    it(`NOT CHECKED when local PostgreSQL is absent (${pg.reason})`, () => {
      if (pgRequired) assert.fail(`GATETEST_REQUIRE_PG=1 but NOT CHECKED: ${pg.reason}`);
      assert.equal(pg.available, false);
    });
  });

pgSuite('GT-F.124 Part 4: scan-cost-meter, ops-app/spend, support/account on real PostgreSQL 16', () => {
  const DB_NAME = 'gt_tenant_rls_p4';
  const roleUrl = (role) => pg.urlFor(DB_NAME).replace('//gt@', `//${role}@`);
  const prevBudget = process.env.GATETEST_DAILY_API_BUDGET_USD;
  let migratorSql;
  let appSql;
  let pinnedPid;

  before(async () => {
    delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    const setup = await pg.runScript(`
      CREATE ROLE gatetest_migrator_p4 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE gatetest_app_p4 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
      ALTER ROLE gatetest_app_p4 SET app.rls_enforce = 'strict';
      CREATE DATABASE ${DB_NAME} OWNER gatetest_migrator_p4;
    `);
    assert.equal(setup.code, 0, setup.err);

    const harden = await pg.runScript(`
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      ALTER SCHEMA public OWNER TO gatetest_migrator_p4;
      GRANT USAGE, CREATE ON SCHEMA public TO gatetest_migrator_p4;
      GRANT CONNECT ON DATABASE ${DB_NAME} TO gatetest_app_p4;
      GRANT USAGE ON SCHEMA public TO gatetest_app_p4;
      REVOKE CREATE ON SCHEMA public FROM gatetest_app_p4;
    `, ['-d', DB_NAME]);
    assert.equal(harden.code, 0, harden.err);

    const migratorAdapter = fromUrl(roleUrl('gatetest_migrator_p4'), PG_ENV);
    const mig = await runMigrations(migratorAdapter, MIGRATIONS_DIR);
    assert.equal(mig.status, 'applied', JSON.stringify(mig));
    assert.ok(mig.applied.includes('0016_tenant_rls_defense_in_depth'));
    gate.useAdapterForTests(migratorAdapter);

    const grant = await pg.runScript(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gatetest_app_p4;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gatetest_app_p4;
    `, ['-d', DB_NAME, '-U', 'gatetest_migrator_p4']);
    assert.equal(grant.code, 0, grant.err);

    migratorSql = createSql(roleUrl('gatetest_migrator_p4'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '2' });
    appSql = createSql(roleUrl('gatetest_app_p4'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '1' });

    const [probe] = await appSql`SELECT pg_backend_pid() AS pid, current_setting('app.rls_enforce', true) AS enf`;
    pinnedPid = probe.pid;
    assert.equal(probe.enf, 'strict');

    await migratorSql`INSERT INTO public.scans (id, session_id, customer_email, repo_url, tier, status, score, created_at) VALUES
      ('p4-scan-a', 'p4-sess-a', ${TENANT_A}, 'https://github.com/acme/alpha', 'full', 'completed', 91, ${NOW.toISOString()}::timestamptz),
      ('p4-scan-b', 'p4-sess-b', ${TENANT_B}, 'https://github.com/other/beta', 'nuclear', 'completed', 77, ${NOW.toISOString()}::timestamptz)`;
    await migratorSql`INSERT INTO public.continuous_subscriptions (stripe_subscription_id, customer_email, repo_url, status, current_period_end) VALUES
      ('sub_p4_b', ${TENANT_B}, 'https://github.com/other/beta', 'active', '2026-12-31T00:00:00Z')`;
    await migratorSql`INSERT INTO public.usage_events (occurred_at, account_key, surface, suite, model_tier, usd_estimated) VALUES
      (${NOW.toISOString()}::timestamptz, ${SERVER_ACCOUNT_KEY}, 'api', 'chat', 'deep', 3.0),
      (${NOW.toISOString()}::timestamptz, ${SERVER_ACCOUNT_KEY}, 'api', 'watches-tick', 'standard', 1.25),
      (${NOW.toISOString()}::timestamptz, ${TENANT_A}, 'api', 'chat', 'deep', 99.0)`;
  });

  after(async () => {
    if (prevBudget === undefined) delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    else process.env.GATETEST_DAILY_API_BUDGET_USD = prevBudget;
    gate.useAdapterForTests(null);
    await closePools();
    pg.stop();
  });

  async function assertSamePidNoBleed() {
    const [row] = await appSql`SELECT pg_backend_pid() AS pid, current_setting('app.tenant_id', true) AS tid, current_setting('app.rls_enforce', true) AS enf`;
    assert.equal(row.pid, pinnedPid, 'poolMax=1 must reuse the exact same PG backend PID');
    assert.ok(!row.tid, `app.tenant_id bled across transaction: ${JSON.stringify(row)}`);
    assert.equal(row.enf, 'strict');
  }

  it('scan-cost-meter isolates Tenant A vs Tenant B on the same pooled PID under strict NOBYPASSRLS', async () => {
    assert.equal((await appSql`SELECT id FROM public.usage_events`).length, 0, 'unscoped strict query sees 0 rows');

    const recA = await Meter.recordScanCost(appSql, {
      accountKey: TENANT_A, scanId: 'p4-cost-a', tier: 'pro', cpuSeconds: 1.5, wallMs: 500, bytesRead: 10000, aiCostUsd: 0.12, occurredAt: NOW,
    }, { requireRls: true });
    assert.ok(Number(recA.id) > 0, `expected inserted id, got ${JSON.stringify(recA.id)}`);
    const qA = await Meter.queryScanCostByTier(appSql, { accountKey: TENANT_A, sinceDays: 7, now: NOW, requireRls: true });
    assert.equal(qA.status, 'checked');
    assert.equal(qA.byTier.pro.scanCount, 1);
    assert.equal(qA.byTier.pro.totalAiCostUsd, 0.12);
    await assertSamePidNoBleed();

    const qBEmpty = await Meter.queryScanCostByTier(appSql, { tenantId: TENANT_B, sinceDays: 7, now: NOW, requireRls: true });
    assert.equal(qBEmpty.status, 'checked');
    assert.deepEqual(qBEmpty.tiers, [], 'Tenant B must see 0 rows of Tenant A');

    const recB = await Meter.recordScanCost(appSql, {
      accountKey: TENANT_B, scanId: 'p4-cost-b', tier: 'quick', cpuSeconds: 0.4, wallMs: 120, bytesRead: 2048, aiCostUsd: 0.03, occurredAt: NOW,
    }, { requireRls: true });
    assert.ok(Number(recB.id) > 0, `expected inserted id, got ${JSON.stringify(recB.id)}`);
    const qB = await Meter.queryScanCostByTier(appSql, { tenantId: TENANT_B, sinceDays: 7, now: NOW, requireRls: true });
    assert.deepEqual(qB.tiers.map((t) => t.tier), ['quick']);
    assert.equal(qB.byTier.quick.scanCount, 1);
    assert.equal(qB.byTier.quick.totalAiCostUsd, 0.03);
    await assertSamePidNoBleed();
  });

  it('ops-app/spend reads server:gatetest rows under strict NOBYPASSRLS with zero leak from Tenant A', async () => {
    const out = await buildSpend({ sql: appSql, env: { GATETEST_SUPPORT_DEEP_DAILY_USD: '10' }, now: NOW, requireRls: true });
    assert.deepEqual(out.deep, { usd: 3, capUsd: 10 });
    assert.deepEqual(out.byMeter, [{ meter: 'chat', usd: 3 }, { meter: 'watches-tick', usd: 1.25 }]);
    await assertSamePidNoBleed();

    try {
      for (const cap of ['10', '2']) {
        process.env.GATETEST_DAILY_API_BUDGET_USD = cap;
        const capped = await buildSpend({ sql: appSql, env: { GATETEST_SUPPORT_DEEP_DAILY_USD: '10' }, now: NOW, requireRls: true });
        assert.deepEqual(capped.today, { usd: 4.25, capUsd: Number(cap) });
        assert.equal(capped.notChecked, undefined);
        assert.deepEqual(capped.deep, { usd: 3, capUsd: 10 });
        await assertSamePidNoBleed();
      }
    } finally {
      delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    }
  });

  it('support/account returns only each tenant own scans under strict NOBYPASSRLS on the same PID', async () => {
    assert.equal((await appSql`SELECT id FROM public.scans`).length, 0, 'unscoped strict scans query sees 0 rows');

    const factsA = await ownAccountFacts(appSql, TENANT_A, { requireRls: true });
    const textA = factsA.facts.map((f) => f.text).join(' ');
    assert.match(textA, /1 hosted scan on record/);
    assert.match(textA, /acme\/alpha/);
    assert.match(textA, /health score 91/);
    assert.doesNotMatch(textA, /other\/beta|77/);
    assert.ok(!factsA.facts.some((f) => f.id.endsWith('_unavailable')));
    await assertSamePidNoBleed();

    const factsB = await ownAccountFacts(appSql, TENANT_B, { requireRls: true });
    const textB = factsB.facts.map((f) => f.text).join(' ');
    assert.match(textB, /1 hosted scan on record/);
    assert.match(textB, /other\/beta/);
    assert.match(textB, /health score 77/);
    assert.match(textB, /Your Continuous subscriptions: other\/beta: active/);
    assert.doesNotMatch(textB, /acme\/alpha|91/);
    assert.ok(!factsB.facts.some((f) => f.id.endsWith('_unavailable')));
    await assertSamePidNoBleed();
  });
});
