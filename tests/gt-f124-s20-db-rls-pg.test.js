'use strict';

/**
 * GT-F.124 + GT-S.20 real PostgreSQL 16 proof:
 *   - Migration 0016 applies cleanly under a dedicated non-superuser migration role.
 *   - App role (NOSUPERUSER, NOBYPASSRLS, no CREATE on schema public) cannot create
 *     objects in public; the migration role can.
 *   - scripts/ops/verify-db-rls.js passes on the hardened app role and blocks
 *     BYPASSRLS / SUPERUSER / CREATE / missing FORCE RLS controls.
 *   - FORCE RLS isolates Tenant A vs Tenant B vs empty tenant across all eight
 *     canonical TENANT_OWNED_TABLES even when queries omit WHERE clauses, blocks
 *     cross-tenant writes (WITH CHECK), resets transaction-local state across
 *     pooled connection reuse, and fails closed under strict mode.
 *
 * When local PostgreSQL 16+ is absent, the real-PG suite reports NOT CHECKED
 * (never a silent pass); GATETEST_REQUIRE_PG=1 fails closed.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { startLocalPg } = require('./helpers/pg-local');
const {
  TENANT_OWNED_TABLES,
  VIOLATION_IDS,
  verifyTransactionTenantScoping,
} = require('../src/core/db-rls-verifier');
const verifyCli = require('../scripts/ops/verify-db-rls');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const { createSql, closePools } = require('../website/app/lib/db-driver');

const ROOT = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const MIGRATION_0016 = path.join(MIGRATIONS_DIR, '0016_tenant_rls_defense_in_depth.sql');
const CLI_SCRIPT = path.join(ROOT, 'scripts', 'ops', 'verify-db-rls.js');
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };

const TENANT_A = 'tenant-a@acme.test';
const TENANT_B = 'tenant-b@other.test';
const TENANT_EMPTY = 'tenant-empty@nobody.test';

function runVerifyCli(args, env) {
  return spawnSync(process.execPath, [CLI_SCRIPT, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 20000,
  });
}

describe('GT-F.124 / GT-S.20: verify-db-rls CLI three-state honesty & migration SQL check', () => {
  it('returns NOT CHECKED (exit 2) when DATABASE_URL is absent or unreachable', async () => {
    const envMissing = { ...PG_ENV };
    delete envMissing.DATABASE_URL;
    const missing = await verifyCli.main(['--json'], envMissing);
    assert.equal(missing.exitCode, verifyCli.EXIT.NOT_CHECKED);
    assert.equal(missing.report.status, 'not_checked');

    const dead = await verifyCli.main(['--json'], { ...PG_ENV, DATABASE_URL: 'postgresql://gt@127.0.0.1:1/none' });
    assert.equal(dead.exitCode, verifyCli.EXIT.NOT_CHECKED);
    assert.equal(dead.report.status, 'not_checked');
  });

  it('rejects malformed role/schema flags as NOT CHECKED (exit 2)', async () => {
    const bad = await verifyCli.main(['--role', 'bad; DROP TABLE scans'], PG_ENV);
    assert.equal(bad.exitCode, verifyCli.EXIT.NOT_CHECKED);
    assert.match(bad.output, /NOT CHECKED/);
  });

  it('migration 0016 passes transaction tenant-scoping verification with zero violations', () => {
    const sqlText = fs.readFileSync(MIGRATION_0016, 'utf8');
    const res = verifyTransactionTenantScoping(sqlText);
    assert.equal(res.status, 'passed');
    assert.deepEqual(res.violations, []);
    for (const table of TENANT_OWNED_TABLES) {
      assert.ok(sqlText.includes(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`), `missing ENABLE RLS for ${table}`);
      assert.ok(sqlText.includes(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`), `missing FORCE RLS for ${table}`);
      assert.ok(sqlText.includes(`CREATE POLICY ${table}_tenant_isolation ON public.${table}`), `missing policy for ${table}`);
    }
  });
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

pgSuite('GT-F.124 + GT-S.20: real PostgreSQL 16 role separation & FORCE RLS proof', () => {
  const DB_NAME = 'gt_rls_proof';
  const roleUrl = (role) => pg.urlFor(DB_NAME).replace('//gt@', `//${role}@`);
  let migratorSql;
  let appSql;

  async function selectAllAsTenant(client, table, tenantId) {
    const [, rows] = await client.transaction([
      client`SELECT set_config('app.tenant_id', ${tenantId}, true)`,
      client.query(`SELECT * FROM public.${table}`, []),
    ]);
    return rows;
  }

  before(async () => {
    const setup = await pg.runScript(`
      CREATE ROLE gatetest_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE gatetest_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
      CREATE DATABASE ${DB_NAME} OWNER gatetest_migrator;
    `);
    assert.equal(setup.code, 0, setup.err);

    const hardenSchema = await pg.runScript(`
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      ALTER SCHEMA public OWNER TO gatetest_migrator;
      GRANT USAGE, CREATE ON SCHEMA public TO gatetest_migrator;
      GRANT CONNECT ON DATABASE ${DB_NAME} TO gatetest_app;
      GRANT USAGE ON SCHEMA public TO gatetest_app;
      REVOKE CREATE ON SCHEMA public FROM gatetest_app;
    `, ['-d', DB_NAME]);
    assert.equal(hardenSchema.code, 0, hardenSchema.err);

    const migratorAdapter = fromUrl(roleUrl('gatetest_migrator'), PG_ENV);
    const mig = await runMigrations(migratorAdapter, MIGRATIONS_DIR);
    assert.equal(mig.status, 'applied', JSON.stringify(mig));
    assert.ok(mig.applied.includes('0016_tenant_rls_defense_in_depth'), `0016 missing from ${JSON.stringify(mig.applied)}`);

    const grantDml = await pg.runScript(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gatetest_app;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gatetest_app;
    `, ['-d', DB_NAME, '-U', 'gatetest_migrator']);
    assert.equal(grantDml.code, 0, grantDml.err);

    migratorSql = createSql(roleUrl('gatetest_migrator'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '2' });
    appSql = createSql(roleUrl('gatetest_app'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '1' });

    // Seed Tenant A, Tenant B, and one NULL-tenant control row across all 8 TENANT_OWNED_TABLES.
    await migratorSql`
      INSERT INTO public.scans (id, session_id, customer_email, repo_url, tier, status)
      VALUES
        ('scan-a', 'sess-a', ${TENANT_A}, 'https://example.test/a/repo', 'full', 'completed'),
        ('scan-b', 'sess-b', ${TENANT_B}, 'https://example.test/b/repo', 'full', 'completed'),
        ('scan-null', 'sess-null', NULL, 'https://example.test/anon/repo', 'quick', 'completed')
    `;
    await migratorSql`
      INSERT INTO public.scan_queue (event_id, repository, sha, tenant_id)
      VALUES
        ('evt-a', 'tenant-a/repo', 'aaa111', ${TENANT_A}),
        ('evt-b', 'tenant-b/repo', 'bbb222', ${TENANT_B})
    `;
    await migratorSql`
      INSERT INTO public.scan_history (repo_hash, tier, total_issues, total_modules, visibility, tenant_id)
      VALUES
        ('hash-a', 'full', 1, 5, 'private', ${TENANT_A}),
        ('hash-b', 'full', 2, 5, 'private', ${TENANT_B})
    `;
    await migratorSql`
      INSERT INTO public.api_keys (id, key_hash, key_prefix, name, customer_email)
      VALUES
        ('key-a', 'sha-a', 'gt_a_', 'Key A', ${TENANT_A}),
        ('key-b', 'sha-b', 'gt_b_', 'Key B', ${TENANT_B})
    `;
    await migratorSql`
      INSERT INTO public.watches (owner_login, target_type, target)
      VALUES
        (${TENANT_A}, 'repo', 'a/repo'),
        (${TENANT_B}, 'repo', 'b/repo')
    `;
    await migratorSql`
      INSERT INTO public.usage_events (account_key, surface, repo)
      VALUES
        (${TENANT_A}, 'api', 'a/repo'),
        (${TENANT_B}, 'api', 'b/repo')
    `;
    await migratorSql`
      INSERT INTO public.fix_recipes (module, finding_type, file_extension, before_hash, before_snippet, after_snippet, tenant_id)
      VALUES
        ('security', 'sqli', '.js', 'h-a', 'bad_a()', 'good_a()', ${TENANT_A}),
        ('security', 'sqli', '.js', 'h-b', 'bad_b()', 'good_b()', ${TENANT_B})
    `;
    await migratorSql`
      INSERT INTO public.live_scan_consents (tenant_id, target_host, granted_by)
      VALUES
        (${TENANT_A}, 'a.example.test', 'owner-a'),
        (${TENANT_B}, 'b.example.test', 'owner-b')
    `;
  });

  after(async () => {
    await closePools();
    pg.stop();
  });

  it('[GT-S.20] app role cannot create objects in public; migration role can', async () => {
    await migratorSql`CREATE TABLE public.migrator_ddl_probe (id INT)`;
    await migratorSql`DROP TABLE public.migrator_ddl_probe`;

    await assert.rejects(
      () => appSql`CREATE TABLE public.app_ddl_probe (id INT)`,
      (err) => err && (err.code === '42501' || /permission denied for schema public/i.test(String(err.message))),
      'app role must not be able to create tables in schema public',
    );
    await assert.rejects(
      () => appSql`CREATE FUNCTION public.app_fn_probe() RETURNS INT LANGUAGE sql AS 'SELECT 1'`,
      (err) => err && (err.code === '42501' || /permission denied for schema public/i.test(String(err.message))),
      'app role must not be able to create functions in schema public',
    );
  });

  it('[GT-S.20][GT-F.124] scripts/ops/verify-db-rls.js passes on hardened app role and blocks insecure controls', async () => {
    const dbEnv = { DATABASE_URL: roleUrl('gatetest_app'), GATETEST_DB_DRIVER: 'pg' };
    const passRun = runVerifyCli(['--role', 'gatetest_app', '--json'], dbEnv);
    assert.equal(passRun.status, 0, passRun.stdout + passRun.stderr);
    const passJson = JSON.parse(passRun.stdout);
    assert.equal(passJson.status, 'passed');
    assert.equal(passJson.checkedTables, TENANT_OWNED_TABLES.length);
    assert.deepEqual(passJson.violations, []);

    const migratorRun = runVerifyCli(['--role', 'gatetest_migrator', '--json'], dbEnv);
    assert.equal(migratorRun.status, 1, migratorRun.stdout + migratorRun.stderr);
    const migratorJson = JSON.parse(migratorRun.stdout);
    assert.equal(migratorJson.status, 'blocked');
    assert.ok(migratorJson.violations.some((v) => v.id === VIOLATION_IDS.APP_ROLE_SCHEMA_CREATE));

    const superRun = runVerifyCli(['--role', 'gt', '--json'], dbEnv);
    assert.equal(superRun.status, 1, superRun.stdout + superRun.stderr);
    const superJson = JSON.parse(superRun.stdout);
    const superIds = superJson.violations.map((v) => v.id);
    assert.ok(superIds.includes(VIOLATION_IDS.APP_ROLE_SUPERUSER));
    assert.ok(superIds.includes(VIOLATION_IDS.APP_ROLE_BYPASSRLS));
    assert.ok(superIds.includes(VIOLATION_IDS.APP_ROLE_SCHEMA_CREATE));

    const unknownRun = runVerifyCli(['--role', 'no_such_role_xyz', '--json'], dbEnv);
    assert.equal(unknownRun.status, 2, unknownRun.stdout + unknownRun.stderr);
    assert.equal(JSON.parse(unknownRun.stdout).status, 'not_checked');

    // Positive control: dropping FORCE RLS on one table must flip verify-db-rls to BLOCKED.
    await migratorSql`ALTER TABLE public.scans NO FORCE ROW LEVEL SECURITY`;
    try {
      const noForceRun = runVerifyCli(['--role', 'gatetest_app', '--json'], dbEnv);
      assert.equal(noForceRun.status, 1, noForceRun.stdout + noForceRun.stderr);
      const noForceJson = JSON.parse(noForceRun.stdout);
      assert.equal(noForceJson.status, 'blocked');
      assert.ok(noForceJson.violations.some((v) => v.id === VIOLATION_IDS.TABLE_MISSING_FORCE_RLS && v.target === 'public.scans'));
    } finally {
      await migratorSql`ALTER TABLE public.scans FORCE ROW LEVEL SECURITY`;
    }
  });

  it('[GT-F.124] non-superuser app role with WHERE clause removed reads only its tenant rows (0 cross-tenant leaks across all 8 tables)', async () => {
    const tenantField = {
      scans: 'customer_email',
      scan_queue: 'tenant_id',
      scan_history: 'tenant_id',
      api_keys: 'customer_email',
      watches: 'owner_login',
      usage_events: 'account_key',
      fix_recipes: 'tenant_id',
      live_scan_consents: 'tenant_id',
    };

    for (const table of TENANT_OWNED_TABLES) {
      const field = tenantField[table];
      const rowsA = await selectAllAsTenant(appSql, table, TENANT_A);
      assert.equal(rowsA.length, 1, `${table}: Tenant A expected 1 row, got ${rowsA.length}`);
      assert.equal(rowsA[0][field], TENANT_A, `${table}: Tenant A leaked non-A row`);

      const rowsB = await selectAllAsTenant(appSql, table, TENANT_B);
      assert.equal(rowsB.length, 1, `${table}: Tenant B expected 1 row, got ${rowsB.length}`);
      assert.equal(rowsB[0][field], TENANT_B, `${table}: Tenant B leaked non-B row`);

      const rowsEmpty = await selectAllAsTenant(appSql, table, TENANT_EMPTY);
      assert.equal(rowsEmpty.length, 0, `${table}: empty tenant must read 0 rows, got ${rowsEmpty.length}`);
    }
  });

  it('[GT-F.124] enforces WITH CHECK on cross-tenant writes, pool-safe SET LOCAL reset, strict fail-closed mode, and FORCE RLS on table owner', async () => {
    await assert.rejects(
      () => appSql.transaction([
        appSql`SELECT set_config('app.tenant_id', ${TENANT_A}, true)`,
        appSql`INSERT INTO public.live_scan_consents (tenant_id, target_host, granted_by) VALUES (${TENANT_B}, 'evil.test', 'attacker')`,
      ]),
      (err) => err && (err.code === '42501' || /row-level security policy/i.test(String(err.message))),
      'Tenant A transaction must not insert a Tenant B row',
    );

    // Pooled single connection (poolMax=1) must not retain app.tenant_id after COMMIT.
    const [afterTx] = await appSql`SELECT current_setting('app.tenant_id', true) AS tid`;
    assert.ok(!afterTx.tid, `app.tenant_id leaked onto pooled session: ${JSON.stringify(afterTx)}`);

    // Strict fail-closed mode with no app.tenant_id returns 0 rows and blocks writes.
    const [, strictRows] = await appSql.transaction([
      appSql`SELECT set_config('app.rls_enforce', 'strict', true)`,
      appSql`SELECT * FROM public.scans`,
    ]);
    assert.equal(strictRows.length, 0, 'strict mode without app.tenant_id must return 0 rows');

    await assert.rejects(
      () => appSql.transaction([
        appSql`SELECT set_config('app.rls_enforce', 'strict', true)`,
        appSql`INSERT INTO public.live_scan_consents (tenant_id, target_host, granted_by) VALUES (${TENANT_A}, 'unscoped.test', 'nobody')`,
      ]),
      (err) => err && (err.code === '42501' || /row-level security policy/i.test(String(err.message))),
      'strict mode without app.tenant_id must reject writes',
    );

    // FORCE RLS also constrains the non-superuser table owner (gatetest_migrator).
    const ownerScoped = await selectAllAsTenant(migratorSql, 'scans', TENANT_A);
    assert.equal(ownerScoped.length, 1);
    assert.equal(ownerScoped[0].customer_email, TENANT_A);
  });
});
