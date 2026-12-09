'use strict';

/**
 * GT-F.124 real PostgreSQL 16 proof for website/app/lib/tenant-rls.js and wired
 * production callers under website/app/ using a non-superuser NOBYPASSRLS role
 * and single-connection pool (GATETEST_DB_POOL_MAX=1).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const h = require('../helpers/verified-session-harness');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');
const { createSql, closePools } = require('../../website/app/lib/db-driver');
const { withTenantTransaction, withTenantQuery } = require('../../website/app/lib/tenant-rls');
const { customerOwnsRepo } = require('../../website/app/lib/repo-ownership');
const spendGuard = require('../../website/app/lib/server-spend-guard');

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
const TENANT_A = 'tenant-a@acme.test';
const TENANT_B = 'tenant-b@other.test';
const OWNER_A = 'owner-a';
const OWNER_B = 'owner-b';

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

pgSuite('GT-F.124: tenant-rls helper & production wiring on real PostgreSQL 16', () => {
  const DB_NAME = 'gt_tenant_rls_tx';
  const roleUrl = (role) => pg.urlFor(DB_NAME).replace('//gt@', `//${role}@`);
  let migratorSql;
  let appSql;

  before(async () => {
    const setup = await pg.runScript(`
      CREATE ROLE gatetest_migrator_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE gatetest_app_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
      CREATE DATABASE ${DB_NAME} OWNER gatetest_migrator_test;
    `);
    assert.equal(setup.code, 0, setup.err);

    const harden = await pg.runScript(`
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      ALTER SCHEMA public OWNER TO gatetest_migrator_test;
      GRANT USAGE, CREATE ON SCHEMA public TO gatetest_migrator_test;
      GRANT CONNECT ON DATABASE ${DB_NAME} TO gatetest_app_test;
      GRANT USAGE ON SCHEMA public TO gatetest_app_test;
      REVOKE CREATE ON SCHEMA public FROM gatetest_app_test;
    `, ['-d', DB_NAME]);
    assert.equal(harden.code, 0, harden.err);

    const migratorAdapter = fromUrl(roleUrl('gatetest_migrator_test'), PG_ENV);
    const mig = await runMigrations(migratorAdapter, MIGRATIONS_DIR);
    assert.equal(mig.status, 'applied', JSON.stringify(mig));
    assert.ok(mig.applied.includes('0016_tenant_rls_defense_in_depth'));
    gate.useAdapterForTests(migratorAdapter);

    const grant = await pg.runScript(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gatetest_app_test;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gatetest_app_test;
    `, ['-d', DB_NAME, '-U', 'gatetest_migrator_test']);
    assert.equal(grant.code, 0, grant.err);

    migratorSql = createSql(roleUrl('gatetest_migrator_test'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '2' });
    appSql = createSql(roleUrl('gatetest_app_test'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '1' });

    await migratorSql`INSERT INTO public.scans (id, session_id, customer_email, repo_url, tier, status, score) VALUES
      ('scan-a', 'sess-a', ${TENANT_A}, 'https://github.com/acme/alpha', 'full', 'completed', 92),
      ('scan-b', 'sess-b', ${TENANT_B}, 'https://github.com/other/beta', 'full', 'completed', 84)`;
    await migratorSql`INSERT INTO public.customers (id, email, github_login) VALUES ('cust-a', ${TENANT_A}, 'acme-a'), ('cust-b', ${TENANT_B}, 'other-b')`;
    await migratorSql`INSERT INTO public.usage_events (account_key, surface, repo, usd_estimated) VALUES (${TENANT_A}, 'api', 'acme/alpha', 1.25), (${TENANT_B}, 'api', 'other/beta', 2.50)`;
  });

  after(async () => { gate.useAdapterForTests(null); await closePools(); pg.stop(); });

  it('withTenantQuery isolates Tenant A vs B with NO WHERE clause and blocks cross-tenant INSERT (42501)', async () => {
    const rowsA = await withTenantQuery(appSql, '  Tenant-A@Acme.Test ', (tx) => tx`SELECT id FROM public.scans`);
    assert.deepEqual(rowsA.map((r) => r.id), ['scan-a']);
    const rowsB = await withTenantQuery(appSql, TENANT_B, (tx) => tx`SELECT id FROM public.scans`);
    assert.deepEqual(rowsB.map((r) => r.id), ['scan-b']);
    await assert.rejects(
      () => withTenantTransaction(appSql, TENANT_A, (tx) => [
        tx`INSERT INTO public.live_scan_consents (tenant_id, target_host, granted_by) VALUES (${TENANT_B}, 'evil.test', 'attacker')`,
      ]),
      (err) => err && err.code === '42501',
    );
  });

  it('single pooled connection (poolMax=1) has zero bleed across Tenant A -> Tenant B -> unscoped strict query', async () => {
    const [pidA, scansA] = await withTenantTransaction(appSql, TENANT_A, (tx) => [tx`SELECT pg_backend_pid() AS pid`, tx`SELECT id FROM public.scans`]);
    const [pidB, scansB] = await withTenantTransaction(appSql, TENANT_B, (tx) => [tx`SELECT pg_backend_pid() AS pid`, tx`SELECT id FROM public.scans`]);
    assert.equal(pidA[0].pid, pidB[0].pid, 'poolMax=1 must reuse one PG backend PID');
    assert.deepEqual(scansA.map((r) => r.id), ['scan-a']);
    assert.deepEqual(scansB.map((r) => r.id), ['scan-b']);

    const [afterCommit] = await appSql`SELECT pg_backend_pid() AS pid, current_setting('app.tenant_id', true) AS tid, current_setting('app.rls_enforce', true) AS enf`;
    assert.equal(afterCommit.pid, pidA[0].pid);
    assert.ok(!afterCommit.tid && !afterCommit.enf, `GUC bled onto pooled session: ${JSON.stringify(afterCommit)}`);

    const [, strictRows] = await appSql.transaction([appSql`SELECT set_config('app.rls_enforce', 'strict', true)`, appSql`SELECT id FROM public.scans`]);
    assert.equal(strictRows.length, 0);
  });

  it('wired production callers enforce tenant isolation under NOBYPASSRLS role on real PG 16', async () => {
    assert.equal((await customerOwnsRepo({ sql: appSql, email: TENANT_A, repoUrl: 'https://github.com/acme/alpha' })).paidScan, true);
    assert.equal((await customerOwnsRepo({ sql: appSql, email: TENANT_B, repoUrl: 'https://github.com/acme/alpha' })).paidScan, false);

    const prevSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = h.SECRET;
    try {
      const callDashboard = (email) => {
        const cs = h.customerSession();
        const { mocks } = h.sessionMocks(cs, h.jar({ gatetest_customer: h.mint(cs, 'verified', email) }));
        return h.loadTsRoute('app/api/dashboard/route.ts', {
          ...mocks,
          '@/app/lib/password-auth-http': { csrfOk: () => true },
          '../../lib/db': { getDb: () => appSql },
          '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
        }).POST(h.request({}));
      };
      const [dashA, dashB] = [await callDashboard(TENANT_A), await callDashboard(TENANT_B)];
      assert.equal(dashA.status, 200);
      assert.deepEqual(dashA.body.scans.map((s) => s.id), ['scan-a']);
      assert.equal(dashB.status, 200);
      assert.deepEqual(dashB.body.scans.map((s) => s.id), ['scan-b']);
    } finally {
      if (prevSecret === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = prevSecret;
    }

    const loadWatches = (login) => h.loadTsRoute('app/api/watches/route.ts', {
      'next/server': { NextResponse: h.FakeResponse, NextRequest: class {} },
      '@/app/lib/admin-guard': { requireAdminRouteAsync: async () => null, adminLoginOfAsync: async () => login },
      '../../lib/db': { getDb: () => appSql },
      '@/app/lib/api-error': { publicError: (e) => ({ error: String(e) }) },
    });
    const created = await loadWatches(OWNER_A).POST(h.request({ body: { target_type: 'repo', target: 'acme/alpha', interval_minutes: 15 } }));
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const watchId = created.body.watch.id;
    await loadWatches(OWNER_B).PATCH(h.request({ url: `https://site.test/api/watches?id=${watchId}`, body: { enabled: false, interval_minutes: 60 } }));
    await loadWatches(OWNER_B).DELETE(h.request({ url: `https://site.test/api/watches?id=${watchId}` }));
    const stillA = await withTenantQuery(appSql, OWNER_A, (tx) => tx`SELECT enabled, interval_minutes FROM public.watches`);
    assert.deepEqual(stillA, [{ enabled: true, interval_minutes: 15 }]);
    await loadWatches(OWNER_A).PATCH(h.request({ url: `https://site.test/api/watches?id=${watchId}`, body: { enabled: false, interval_minutes: 30 } }));
    assert.deepEqual(await withTenantQuery(appSql, OWNER_A, (tx) => tx`SELECT enabled, interval_minutes FROM public.watches`), [{ enabled: false, interval_minutes: 30 }]);
    await loadWatches(OWNER_A).DELETE(h.request({ url: `https://site.test/api/watches?id=${watchId}` }));
    assert.equal((await withTenantQuery(appSql, OWNER_A, (tx) => tx`SELECT id FROM public.watches`)).length, 0);

    const prevBudget = process.env.GATETEST_DAILY_API_BUDGET_USD;
    process.env.GATETEST_DAILY_API_BUDGET_USD = '5';
    try {
      const res = await spendGuard.reserveSpend({ sql: appSql, route: '/api/chat', estimatedUsd: 1, requestId: 'gtf124-rls-probe' });
      assert.equal(res.allowed, true, JSON.stringify(res));
      assert.equal(res.mode, 'postgres');
      const rel = await spendGuard.releaseSpend({ sql: appSql, reservationId: res.reservationId });
      assert.equal(rel.released, true, JSON.stringify(rel));
      assert.equal(rel.mode, 'postgres');
    } finally {
      if (prevBudget === undefined) delete process.env.GATETEST_DAILY_API_BUDGET_USD; else process.env.GATETEST_DAILY_API_BUDGET_USD = prevBudget;
    }
  });
});
