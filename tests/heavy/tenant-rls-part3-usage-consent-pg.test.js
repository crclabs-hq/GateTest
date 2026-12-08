'use strict';

/**
 * GT-F.124 Part 3 real PostgreSQL 16 proof for live-scan-consent-store.js
 * (`live_scan_consents`) and usage-ledger.js (`usage_events`) under a
 * non-superuser NOBYPASSRLS role with `app.rls_enforce = 'strict'` and
 * single-connection pool (`GATETEST_DB_POOL_MAX=1`, exact PID reuse).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');
const { createSql, closePools } = require('../../website/app/lib/db-driver');
const { withTenantQuery } = require('../../website/app/lib/tenant-rls');
const consentStore = require('../../website/app/lib/live-scan-consent-store');
const usageLedger = require('../../website/app/lib/usage-ledger');

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
const TENANT_A_EMAIL = 'email:tenant-a@acme.test';
const TENANT_A_KEY = 'apikey:key-a';
const TENANT_B_EMAIL = 'email:tenant-b@other.test';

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

pgSuite('GT-F.124 Part 3: live_scan_consents & usage_events strict RLS on real PostgreSQL 16', () => {
  const DB_NAME = 'gt_tenant_rls_part3';
  const roleUrl = (role) => pg.urlFor(DB_NAME).replace('//gt@', `//${role}@`);
  let appSql;

  before(async () => {
    const setup = await pg.runScript(`
      CREATE ROLE gt_migrator_p3 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE gt_app_p3 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
      ALTER ROLE gt_app_p3 SET app.rls_enforce = 'strict';
      CREATE DATABASE ${DB_NAME} OWNER gt_migrator_p3;
    `);
    assert.equal(setup.code, 0, setup.err);

    const harden = await pg.runScript(`
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      ALTER SCHEMA public OWNER TO gt_migrator_p3;
      GRANT USAGE, CREATE ON SCHEMA public TO gt_migrator_p3;
      GRANT CONNECT ON DATABASE ${DB_NAME} TO gt_app_p3;
      GRANT USAGE ON SCHEMA public TO gt_app_p3;
      REVOKE CREATE ON SCHEMA public FROM gt_app_p3;
    `, ['-d', DB_NAME]);
    assert.equal(harden.code, 0, harden.err);

    const migratorAdapter = fromUrl(roleUrl('gt_migrator_p3'), PG_ENV);
    const mig = await runMigrations(migratorAdapter, MIGRATIONS_DIR);
    assert.equal(mig.status, 'applied', JSON.stringify(mig));
    assert.ok(mig.applied.includes('0016_tenant_rls_defense_in_depth'));
    gate.useAdapterForTests(migratorAdapter);

    const grant = await pg.runScript(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gt_app_p3;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gt_app_p3;
    `, ['-d', DB_NAME, '-U', 'gt_migrator_p3']);
    assert.equal(grant.code, 0, grant.err);

    appSql = createSql(roleUrl('gt_app_p3'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '1' });
  });

  after(async () => { gate.useAdapterForTests(null); await closePools(); pg.stop(); });

  it('live_scan_consents isolates Tenant A vs B on same backend PID, enforces expiry, and fails closed unscoped', async () => {
    const [pid0] = await appSql`SELECT pg_backend_pid() AS pid`;
    const now = new Date('2026-12-08T12:00:00Z');
    const future = new Date('2027-01-01T00:00:00Z');
    const past = new Date('2026-01-01T00:00:00Z');

    const granted = await consentStore.grantLiveScanConsent(appSql, {
      tenantId: '  Tenant-A@Acme.Test ', targetHost: 'App.Example.COM.', grantedBy: 'owner-a', expiresAt: future,
    });
    assert.equal(granted.tenant_id, 'tenant-a@acme.test');
    assert.equal(granted.target_host, 'app.example.com');
    await consentStore.grantLiveScanConsent(appSql, {
      tenantId: 'tenant-a@acme.test', targetHost: 'expired.example.com', grantedBy: 'owner-a', expiresAt: past,
    });

    assert.equal((await consentStore.hasActiveLiveScanConsent(appSql, { tenantId: 'tenant-a@acme.test', targetHost: 'app.example.com', now })).active, true);
    assert.equal((await consentStore.hasActiveLiveScanConsent(appSql, { tenantId: 'tenant-a@acme.test', targetHost: 'expired.example.com', now })).active, false);

    // Tenant B on exact same pooled backend PID sees zero rows and cannot revoke Tenant A.
    const [pidB] = await withTenantQuery(appSql, 'tenant-b@other.test', (tx) => tx`SELECT pg_backend_pid() AS pid`, { readOnly: true });
    assert.equal(pidB.pid, pid0.pid, 'poolMax=1 must reuse the exact PG backend PID');
    assert.equal((await consentStore.hasActiveLiveScanConsent(appSql, { tenantId: 'tenant-b@other.test', targetHost: 'app.example.com', now })).active, false);
    assert.deepEqual(await consentStore.listLiveScanConsentsForTenant(appSql, 'tenant-b@other.test'), []);
    assert.deepEqual(await consentStore.revokeLiveScanConsent(appSql, { tenantId: 'tenant-b@other.test', targetHost: 'app.example.com' }), { revokedCount: 0, ids: [] });
    assert.equal((await consentStore.hasActiveLiveScanConsent(appSql, { tenantId: 'tenant-a@acme.test', targetHost: 'app.example.com', now })).active, true);

    const revA = await consentStore.revokeLiveScanConsent(appSql, { tenantId: 'tenant-a@acme.test', targetHost: 'app.example.com' });
    assert.equal(revA.revokedCount, 1);
    assert.equal((await consentStore.hasActiveLiveScanConsent(appSql, { tenantId: 'tenant-a@acme.test', targetHost: 'app.example.com', now })).active, false);
    assert.equal((await consentStore.listLiveScanConsentsForTenant(appSql, 'tenant-a@acme.test')).length, 1);
    assert.equal((await consentStore.listLiveScanConsentsForTenant(appSql, 'tenant-a@acme.test', { includeRevoked: true })).length, 2);

    // Unscoped strict role queries fail closed: 0 rows on SELECT, 42501 on INSERT, zero GUC bleed.
    const [afterCheck] = await appSql`SELECT pg_backend_pid() AS pid, current_setting('app.tenant_id', true) AS tid`;
    assert.equal(afterCheck.pid, pid0.pid);
    assert.ok(!afterCheck.tid, `app.tenant_id bled onto pooled session: ${afterCheck.tid}`);
    assert.equal((await appSql`SELECT id FROM public.live_scan_consents`).length, 0);
    await assert.rejects(
      () => appSql`INSERT INTO public.live_scan_consents (tenant_id, target_host) VALUES ('tenant-a@acme.test', 'unscoped.test')`,
      (err) => err && err.code === '42501',
    );
  });

  it('usage-ledger isolates Tenant A (single + multi-key) vs Tenant B on same PID and blocks unscoped access', async () => {
    const [pid0] = await appSql`SELECT pg_backend_pid() AS pid`;
    const t1 = new Date('2026-12-08T10:00:00Z');
    const t2 = new Date('2026-12-08T11:00:00Z');
    const t3 = new Date('2026-12-08T12:00:00Z');
    const win = { from: new Date('2026-12-08T00:00:00Z'), to: new Date('2026-12-08T23:59:59Z') };

    const a1 = await usageLedger.recordUsage(appSql, { accountKey: TENANT_A_EMAIL, surface: 'api', tokensIn: 100, tokensOut: 20, aiCalls: 1, usdEstimated: 0.25, occurredAt: t1 });
    const b1 = await usageLedger.recordUsage(appSql, { accountKey: TENANT_B_EMAIL, surface: 'api', tokensIn: 900, tokensOut: 100, aiCalls: 3, usdEstimated: 9.5, occurredAt: t2 });
    const a2 = await usageLedger.recordUsage(appSql, { accountKey: TENANT_A_KEY, surface: 'hosted-fix', keyOwner: 'byok', tokensIn: 50, tokensOut: 10, aiCalls: 1, usdEstimated: 0.1, occurredAt: t2 });
    const a3 = await usageLedger.recordUsage(appSql, { accountKey: TENANT_A_EMAIL, surface: 'web', tokensIn: 200, tokensOut: 30, aiCalls: 1, usdEstimated: 0.4, occurredAt: t3 });
    assert.ok(a1.id && b1.id && a2.id && a3.id);

    const singleA = await usageLedger.summarizeUsage(appSql, TENANT_A_EMAIL, win);
    assert.equal(singleA.totals.events, 2);
    assert.equal(singleA.totals.usdEstimated, 0.65);

    const multiA = await usageLedger.summarizeUsage(appSql, [TENANT_A_EMAIL, TENANT_A_KEY], win);
    assert.equal(multiA.totals.events, 3);
    assert.equal(multiA.totals.usdEstimated, 0.75);
    assert.equal(multiA.totals.usdByok, 0.1);
    assert.equal(multiA.totals.usdGatetestPaid, 0.65);
    assert.equal(multiA.bySurface['hosted-fix'].events, 1);

    const page1 = await usageLedger.listUsage(appSql, [TENANT_A_EMAIL, TENANT_A_KEY], { limit: 2, ...win });
    assert.deepEqual(page1.events.map((e) => e.id), [Number(a3.id), Number(a2.id)]);
    assert.equal(page1.nextCursor, Number(a2.id));
    const page2 = await usageLedger.listUsage(appSql, [TENANT_A_EMAIL, TENANT_A_KEY], { limit: 2, cursor: page1.nextCursor, ...win });
    assert.deepEqual(page2.events.map((e) => e.id), [Number(a1.id)]);
    assert.equal(page2.nextCursor, null);

    const sumB = await usageLedger.summarizeUsage(appSql, TENANT_B_EMAIL, win);
    assert.equal(sumB.totals.events, 1);
    assert.equal(sumB.totals.usdEstimated, 9.5);
    const listB = await usageLedger.listUsage(appSql, TENANT_B_EMAIL, win);
    assert.deepEqual(listB.events.map((e) => e.id), [Number(b1.id)]);

    const [afterCheck] = await appSql`SELECT pg_backend_pid() AS pid, current_setting('app.tenant_id', true) AS tid`;
    assert.equal(afterCheck.pid, pid0.pid, 'poolMax=1 must stay on single PG backend PID');
    assert.ok(!afterCheck.tid);
    assert.equal((await appSql`SELECT id FROM public.usage_events`).length, 0);
    await assert.rejects(
      () => appSql`INSERT INTO public.usage_events (account_key, surface) VALUES (${TENANT_A_EMAIL}, 'api')`,
      (err) => err && err.code === '42501',
    );
  });
});
