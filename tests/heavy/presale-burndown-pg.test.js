'use strict';

/**
 * GT-C.24 real PostgreSQL 16 proof for scan_history._severity persistence,
 * presale burn-down calculation (downward/upward/cleared/legacy NOT CHECKED),
 * strict RLS tenant isolation (NOBYPASSRLS + poolMax=1), and existing
 * module_summary reader compatibility.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');
const { createSql, closePools } = require('../../website/app/lib/db-driver');
const { withTenantQuery, TENANT_SCOPE_REQUIRED, TenantScopeError } = require('../../website/app/lib/tenant-rls');
const historyStore = require('../../website/app/lib/scan-history-store');
const { buildTrendFromHistory } = require('../../website/app/lib/weekly-digest');
const { siteModelFromRow } = require('../../website/app/lib/grade-page-site');

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
const TENANT_A = 'founder-a@acme.test';
const TENANT_B = 'founder-b@other.test';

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

pgSuite('GT-C.24 presale burn-down & tenant RLS on real PostgreSQL 16 (poolMax=1)', () => {
  const DB_NAME = 'gt_presale_burndown_pg';
  const roleUrl = (role) => pg.urlFor(DB_NAME).replace('//gt@', `//${role}@`);
  let appSql;

  before(async () => {
    const setup = await pg.runScript(`
      CREATE ROLE gatetest_migrator_c24 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE gatetest_app_c24 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
      ALTER ROLE gatetest_app_c24 SET app.rls_enforce = 'strict';
      CREATE DATABASE ${DB_NAME} OWNER gatetest_migrator_c24;
    `);
    assert.equal(setup.code, 0, setup.err);
    const harden = await pg.runScript(`
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      ALTER SCHEMA public OWNER TO gatetest_migrator_c24;
      GRANT USAGE, CREATE ON SCHEMA public TO gatetest_migrator_c24;
      GRANT CONNECT ON DATABASE ${DB_NAME} TO gatetest_app_c24;
      GRANT USAGE ON SCHEMA public TO gatetest_app_c24;
      REVOKE CREATE ON SCHEMA public FROM gatetest_app_c24;
    `, ['-d', DB_NAME]);
    assert.equal(harden.code, 0, harden.err);
    const migratorAdapter = fromUrl(roleUrl('gatetest_migrator_c24'), PG_ENV);
    const mig = await runMigrations(migratorAdapter, MIGRATIONS_DIR);
    assert.equal(mig.status, 'applied', JSON.stringify(mig));
    assert.ok(mig.applied.includes('0016_tenant_rls_defense_in_depth'));
    gate.useAdapterForTests(migratorAdapter);
    const grant = await pg.runScript(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gatetest_app_c24;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gatetest_app_c24;
    `, ['-d', DB_NAME, '-U', 'gatetest_migrator_c24']);
    assert.equal(grant.code, 0, grant.err);
    appSql = createSql(roleUrl('gatetest_app_c24'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '1' });
  });

  after(async () => { gate.useAdapterForTests(null); await closePools(); pg.stop(); });

  it('persists _severity across rescans -> CHECKED down/cleared/up burn-down; existing readers remain compatible', async () => {
    const repoUrl = 'https://github.com/founder/acquire-me';
    const modsBad = [{ name: 'security', status: 'failed', issues: 13 }, { name: 'lint', status: 'passed', issues: 0 }];
    const modsMid = [{ name: 'security', status: 'failed', issues: 4 }, { name: 'lint', status: 'passed', issues: 0 }];
    const modsClean = [{ name: 'security', status: 'passed', issues: 0 }, { name: 'lint', status: 'passed', issues: 0 }];

    const r1 = await historyStore.saveScanResult({
      sql: appSql, repoUrl, tier: 'full', totalIssues: 13, totalModules: 2, modules: modsBad,
      severity: { critical: 4, high: 9 }, tenantId: TENANT_A,
    });
    const r2 = await historyStore.recordCompletedScan({
      sql: appSql, repoUrl, tier: 'full',
      scanResult: {
        totalIssues: 4, totalModules: 2, duration: 900, modules: modsMid,
        findings: [{ severity: 'critical' }, { severity: 'high' }, { severity: 'high' }, { severity: 'high' }],
      },
      tenantId: TENANT_A,
    });
    const r3 = await historyStore.recordCompletedScan({
      sql: appSql, repoUrl, tier: 'full',
      scanResult: { totalIssues: 0, totalModules: 2, duration: 750, modules: modsClean, summary: { critical: 0, high: 0 } },
      tenantId: TENANT_A,
    });
    assert.ok(r1.id && r2.recorded && r3.recorded);

    // Space timestamps explicitly so ordering is deterministic regardless of sub-millisecond insert speed.
    await withTenantQuery(appSql, TENANT_A, (tx) => tx`UPDATE scan_history SET scanned_at = '2026-12-03T10:00:00Z' WHERE id = ${r1.id}`);
    await withTenantQuery(appSql, TENANT_A, (tx) => tx`UPDATE scan_history SET scanned_at = '2026-12-05T10:00:00Z' WHERE id = ${r2.id}`);
    await withTenantQuery(appSql, TENANT_A, (tx) => tx`UPDATE scan_history SET scanned_at = '2026-12-08T10:00:00Z' WHERE id = ${r3.id}`);

    const burn = await historyStore.getPresaleBurndownForRepo(appSql, repoUrl, ' Founder-A@Acme.Test ');
    assert.equal(burn.status, 'CHECKED');
    assert.equal(burn.checkedCount, 3);
    assert.equal(burn.trend, 'down');
    assert.equal(burn.cleared, true);
    assert.deepEqual(burn.rescans.map((x) => x.total), [13, 4, 0]);
    assert.deepEqual(burn.rescans.map((x) => x.delta), [null, -9, -4]);

    // Real PG JSONB round-trip through existing module_summary readers.
    const rows = await historyStore.getRepoHistory(appSql, repoUrl, 10, { tenantId: TENANT_A });
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[0].module_summary._severity, { critical: 0, high: 0 });
    assert.deepEqual(historyStore.countModuleStatuses(rows[0].module_summary), { passed: 2, failed: 0, skipped: 0, unknown: 0 });
    assert.equal(historyStore.completenessOfStoredModules(rows[0].module_summary).state, 'complete');
    const freshRows = rows.map((row) => ({ ...row, scanned_at: new Date().toISOString() }));
    const digestTrend = buildTrendFromHistory(freshRows);
    assert.equal(digestTrend.lastGrade, 'A');
    const siteModel = siteModelFromRow('acquire-me.example', rows[0]);
    assert.equal(siteModel.modulesChecked, 2);
    assert.notEqual(siteModel.grade, null);

    // Upward regression control.
    const r4 = await historyStore.saveScanResult({
      sql: appSql, repoUrl, tier: 'full', totalIssues: 16, totalModules: 2, modules: modsBad,
      critical: 6, high: 10, tenantId: TENANT_A,
    });
    await withTenantQuery(appSql, TENANT_A, (tx) => tx`UPDATE scan_history SET scanned_at = '2026-12-09T10:00:00Z' WHERE id = ${r4.id}`);
    const regressed = await historyStore.getPresaleBurndownForRepo(appSql, repoUrl, TENANT_A);
    assert.equal(regressed.status, 'CHECKED');
    assert.equal(regressed.trend, 'up');
    assert.equal(regressed.cleared, false);

    // Partial/crashed latest scan after a clean scan MUST NOT report cleared: true.
    const cleanRepo = 'https://github.com/founder/clean-then-partial';
    const c1 = await historyStore.saveScanResult({
      sql: appSql, repoUrl: cleanRepo, tier: 'full', totalIssues: 0, totalModules: 2, modules: modsClean,
      report: { engine: 'cli', findings: [], totalIssues: 0, unparsedFiles: 0 }, tenantId: TENANT_A,
    });
    const c2 = await historyStore.recordCompletedScan({
      sql: appSql, repoUrl: cleanRepo, tier: 'full',
      scanResult: {
        totalIssues: 0, totalModules: 2, duration: 400,
        modules: [{ name: 'security', status: 'passed', issues: 0 }, { name: 'lint', status: 'failed', issues: 0, crashed: 'OOM' }],
        findings: [],
      },
      tenantId: TENANT_A,
    });
    await withTenantQuery(appSql, TENANT_A, (tx) => tx`UPDATE scan_history SET scanned_at = '2026-12-08T10:00:00Z' WHERE id = ${c1.id}`);
    await withTenantQuery(appSql, TENANT_A, (tx) => tx`UPDATE scan_history SET scanned_at = '2026-12-09T10:00:00Z' WHERE id = ${c2.id}`);
    const afterCrashed = await historyStore.getPresaleBurndownForRepo(appSql, cleanRepo, TENANT_A, null);
    assert.equal(afterCrashed.status, 'CHECKED');
    assert.equal(afterCrashed.rescans[1].status, 'NOT CHECKED');
    assert.equal(afterCrashed.cleared, false);

    // Zero-module saveScanResult & diff-scoped PR scan MUST omit _severity and NEVER mark cleared: true.
    const diffRepo = 'https://github.com/founder/diff-and-empty';
    await historyStore.saveScanResult({
      sql: appSql, repoUrl: diffRepo, tier: 'full', totalIssues: 0, totalModules: 0, modules: [],
      severity: { critical: 0, high: 0 }, tenantId: TENANT_A,
    });
    await historyStore.recordCompletedScan({
      sql: appSql, repoUrl: diffRepo, tier: 'full',
      scanResult: {
        totalIssues: 0, totalModules: 2, duration: 300, modules: modsClean, findings: [], engine: 'cli',
        engineMeta: { diffScope: { scope: 'diff', filesNotChecked: 120 } },
      },
      tenantId: TENANT_A,
    });
    const diffBurn = await historyStore.getPresaleBurndownForRepo(appSql, diffRepo, TENANT_A);
    assert.equal(diffBurn.status, 'NOT CHECKED');
    assert.equal(diffBurn.checkedCount, 0);
    assert.equal(diffBurn.cleared, false);
  });

  it('legacy scans without _severity read NOT CHECKED (never 0, never cleared)', async () => {
    const repoUrl = 'https://github.com/founder/legacy-repo';
    const leg = await historyStore.saveScanResult({
      sql: appSql, repoUrl, tier: 'quick', totalIssues: 2, totalModules: 1,
      modules: [{ name: 'lint', status: 'failed', issues: 2 }], tenantId: TENANT_A,
    });
    assert.ok(leg.id);
    const rows = await historyStore.getRepoHistory(appSql, repoUrl, 5, { tenantId: TENANT_A });
    assert.equal(Array.isArray(rows[0].module_summary), true, 'legacy write must remain a plain module array');

    const onlyLegacy = await historyStore.getPresaleBurndownForRepo(appSql, repoUrl, TENANT_A);
    assert.equal(onlyLegacy.status, 'NOT CHECKED');
    assert.equal(onlyLegacy.checkedCount, 0);
    assert.equal(onlyLegacy.cleared, false);
    assert.equal(onlyLegacy.rescans[0].status, 'NOT CHECKED');
    assert.equal(onlyLegacy.rescans[0].critical, null);
    assert.equal(onlyLegacy.rescans[0].high, null);
  });

  it('RLS tenant isolation on same PG backend PID: Tenant B cannot read Tenant A burn-down', async () => {
    const repoUrl = 'https://github.com/founder/acquire-me';
    const [pidA] = await withTenantQuery(appSql, TENANT_A, (tx) => tx`SELECT pg_backend_pid() AS pid`);
    const [pidB] = await withTenantQuery(appSql, TENANT_B, (tx) => tx`SELECT pg_backend_pid() AS pid`);
    assert.equal(pidA.pid, pidB.pid, 'poolMax=1 must reuse one PG backend PID');

    const bBefore = await historyStore.getPresaleBurndownForRepo(appSql, repoUrl, TENANT_B);
    assert.equal(bBefore.status, 'NOT CHECKED');
    assert.deepEqual(bBefore.rescans, []);

    await historyStore.saveScanResult({
      sql: appSql, repoUrl, tier: 'full', totalIssues: 0, totalModules: 1,
      modules: [{ name: 'sec', status: 'passed', issues: 0 }],
      severity: { critical: 0, high: 0 }, tenantId: TENANT_B,
    });
    const bAfter = await historyStore.getPresaleBurndownForRepo(appSql, repoUrl, TENANT_B);
    assert.equal(bAfter.status, 'CHECKED');
    assert.equal(bAfter.checkedCount, 1);
    assert.equal(bAfter.cleared, true);

    const aStill = await historyStore.getPresaleBurndownForRepo(appSql, repoUrl, TENANT_A);
    assert.equal(aStill.checkedCount, 4);
    assert.equal(aStill.cleared, false);

    await assert.rejects(
      () => historyStore.getPresaleBurndownForRepo(appSql, repoUrl, ''),
      (e) => e instanceof TenantScopeError && e.code === TENANT_SCOPE_REQUIRED,
    );
    const [session] = await appSql`SELECT current_setting('app.tenant_id', true) AS tid`;
    assert.ok(!session.tid, `app.tenant_id bled onto pooled session: ${JSON.stringify(session)}`);
  });
});
