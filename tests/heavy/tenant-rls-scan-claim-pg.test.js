'use strict';

/**
 * GT-F.124 real PostgreSQL 16/17 isolation proof for website/app/lib/scan-claim.js.
 * Proves per-transaction FORCE RLS on `public.scans` under a non-superuser
 * NOBYPASSRLS role with single-connection pooling (GATETEST_DB_POOL_MAX=1).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const { createSql, closePools } = require('../../website/app/lib/db-driver');
const { withTenantQuery, withTenantTransaction } = require('../../website/app/lib/tenant-rls');
const claim = require('../../website/app/lib/scan-claim');

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
const TENANT_A = 'alice@example.com';
const TENANT_B = 'bob@example.com';
const SCAN_ID = 'scn_0123456789abcdef01';
const SAMPLE_CLAIM = claim.claimFromResult({
  scanId: SCAN_ID,
  repo_url: 'https://github.com/expressjs/express',
  scannedAt: '2026-10-08T09:00:00.000Z',
  healthScore: 93,
  grade: 'A',
  blockingCount: 0,
  warningCount: 1,
  totalIssues: 1,
  modules: [{ name: 'syntax' }, { name: 'secrets' }],
  totalModules: 2,
  coverage: { wallMs: 510 },
  gradeSummary: '0 blocking, 1 warning',
});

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

pgSuite('GT-F.124: scan-claim store tenant RLS isolation on real PostgreSQL', () => {
  const DB_NAME = 'gt_tenant_rls_scan_claim';
  const roleUrl = (role) => pg.urlFor(DB_NAME).replace('//gt@', `//${role}@`);
  let appSql;

  before(async () => {
    const setup = await pg.runScript(`
      CREATE ROLE gt_claim_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE gt_claim_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
      CREATE DATABASE ${DB_NAME} OWNER gt_claim_migrator;
    `);
    assert.equal(setup.code, 0, setup.err);

    const harden = await pg.runScript(`
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      ALTER SCHEMA public OWNER TO gt_claim_migrator;
      GRANT USAGE, CREATE ON SCHEMA public TO gt_claim_migrator;
      GRANT CONNECT ON DATABASE ${DB_NAME} TO gt_claim_app;
      GRANT USAGE ON SCHEMA public TO gt_claim_app;
      REVOKE CREATE ON SCHEMA public FROM gt_claim_app;
    `, ['-d', DB_NAME]);
    assert.equal(harden.code, 0, harden.err);

    const migratorAdapter = fromUrl(roleUrl('gt_claim_migrator'), PG_ENV);
    const mig = await runMigrations(migratorAdapter, MIGRATIONS_DIR);
    assert.equal(mig.status, 'applied', JSON.stringify(mig));
    assert.ok(mig.applied.includes('0016_tenant_rls_defense_in_depth'));

    const grant = await pg.runScript(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gt_claim_app;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gt_claim_app;
    `, ['-d', DB_NAME, '-U', 'gt_claim_migrator']);
    assert.equal(grant.code, 0, grant.err);

    appSql = createSql(roleUrl('gt_claim_app'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '1' });
  });

  after(async () => { await closePools(); pg.stop(); });

  it('isolates Alice vs Bob claims on the exact same pooled PG backend PID with zero bleed', async () => {
    const [roleInfo] = await appSql`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
    assert.deepEqual(roleInfo, { rolsuper: false, rolbypassrls: false });

    const store = claim.createClaimStore(appSql);
    const savedA = await store.save(SAMPLE_CLAIM, '  Alice@Example.com  ');
    assert.deepEqual(savedA, { ok: true, id: claim.claimRowId(SCAN_ID, TENANT_A) });
    assert.equal(await store.state(SCAN_ID, TENANT_A), 'saved');

    const [pidA, rowsA] = await withTenantTransaction(appSql, TENANT_A, (tx) => [
      tx`SELECT pg_backend_pid() AS pid`,
      tx`SELECT id, customer_email, tier FROM public.scans`,
    ]);
    assert.equal(rowsA.length, 1);
    assert.equal(rowsA[0].id, savedA.id);
    assert.equal(rowsA[0].customer_email, TENANT_A);
    assert.equal(rowsA[0].tier, claim.FREE_TIER);

    assert.equal(await store.state(SCAN_ID, TENANT_B), 'not_saved');
    const [pidB, rowsB] = await withTenantTransaction(appSql, TENANT_B, (tx) => [
      tx`SELECT pg_backend_pid() AS pid`,
      tx`SELECT id, customer_email FROM public.scans`,
    ]);
    assert.equal(pidB[0].pid, pidA[0].pid, 'GATETEST_DB_POOL_MAX=1 must reuse the exact same backend PID');
    assert.equal(rowsB.length, 0, 'Tenant B must see 0 rows of Tenant A even with no WHERE clause');

    const savedB = await store.save(SAMPLE_CLAIM, TENANT_B);
    assert.deepEqual(savedB, { ok: true, id: claim.claimRowId(SCAN_ID, TENANT_B) });
    assert.equal(await store.state(SCAN_ID, TENANT_B), 'saved');
    const onlyB = await withTenantQuery(appSql, TENANT_B, (tx) => tx`SELECT id, customer_email FROM public.scans`);
    assert.deepEqual(onlyB.map((r) => r.customer_email), [TENANT_B]);
  });

  it('fails closed on cross-tenant spoofed INSERT (42501), unscoped strict queries, and control-char email', async () => {
    const store = claim.createClaimStore(appSql);
    assert.deepEqual(await store.save(SAMPLE_CLAIM, 'alice@example.com\n'), { ok: false, reason: 'no_email' });

    await assert.rejects(
      () => withTenantQuery(appSql, TENANT_B, (tx) => tx`
        INSERT INTO public.scans (id, session_id, customer_email, repo_url, tier, status)
        VALUES ('claim_spoof_1', 'claim_spoof_1', ${TENANT_A}, 'https://github.com/expressjs/express', 'free', 'completed')
      `),
      (err) => err && err.code === '42501',
    );

    const [afterTx] = await appSql`SELECT current_setting('app.tenant_id', true) AS tid, current_setting('app.rls_enforce', true) AS enf`;
    assert.ok(!afterTx.tid && !afterTx.enf, `GUC leaked onto pooled session: ${JSON.stringify(afterTx)}`);

    const [, strictSelect] = await appSql.transaction([
      appSql`SELECT set_config('app.rls_enforce', 'strict', true)`,
      appSql`SELECT id FROM public.scans`,
    ]);
    assert.equal(strictSelect.length, 0);

    await assert.rejects(
      () => appSql.transaction([
        appSql`SELECT set_config('app.rls_enforce', 'strict', true)`,
        appSql`INSERT INTO public.scans (id, session_id, customer_email, repo_url, tier, status)
               VALUES ('claim_unscoped_1', 'claim_unscoped_1', ${TENANT_A}, 'https://github.com/expressjs/express', 'free', 'completed')`,
      ]),
      (err) => err && err.code === '42501',
    );
  });
});
