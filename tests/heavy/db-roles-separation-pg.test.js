'use strict';

/**
 * GT-S.20 heavy real-PostgreSQL least-privilege role separation proof:
 *   - Provisions gatetest_migrator + gatetest_app via scripts/new-box/pg-app-roles.sql
 *     (run multiple times to prove idempotency and privilege-drift self-heal).
 *   - Proves gatetest_app has NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION,
 *     NOBYPASSRLS, NOINHERIT, 60s idle_in_transaction_session_timeout, and
 *     has_schema_privilege('gatetest_app', 'public', 'CREATE') = false.
 *   - Control pair: gatetest_app rejects CREATE/ALTER/DROP/TRUNCATE/CREATE FUNCTION
 *     with SQLSTATE 42501 while succeeding on DML (including future tables via
 *     ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator) and RLS tenant queries;
 *     gatetest_migrator succeeds on full schema migrations and DDL.
 *   - Verifies scripts/ops/verify-db-rls.js --role gatetest_app --migrator-role gatetest_migrator
 *     passes on the hardened pair and blocks insecure or drifted controls.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { startLocalPg } = require('../helpers/pg-local');
const {
  TENANT_OWNED_TABLES,
  VIOLATION_IDS,
  verifyTransactionTenantScoping,
} = require('../../src/core/db-rls-verifier');
const verifyCli = require('../../scripts/ops/verify-db-rls');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const { createSql, closePools } = require('../../website/app/lib/db-driver');

const ROOT = path.resolve(__dirname, '..', '..');
const ROLES_SQL_PATH = path.join(ROOT, 'scripts', 'new-box', 'pg-app-roles.sql');
const BOOTSTRAP_PATH = path.join(ROOT, 'scripts', 'new-box', 'bootstrap.sh');
const MIGRATIONS_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const CLI_SCRIPT = path.join(ROOT, 'scripts', 'ops', 'verify-db-rls.js');
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };

function runVerifyCli(args, env) {
  return spawnSync(process.execPath, [CLI_SCRIPT, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 20000,
  });
}

describe('GT-S.20: pg-app-roles.sql contract & bootstrap wiring', () => {
  it('pg-app-roles.sql enforces least-privilege attributes, default privileges, and zero passwords', () => {
    const sqlText = fs.readFileSync(ROLES_SQL_PATH, 'utf8');
    assert.doesNotMatch(sqlText, /PASSWORD\s+'/i, 'peer-auth roles must not embed passwords');
    assert.match(sqlText, /ALTER ROLE gatetest_migrator[\s\S]*NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
    assert.match(sqlText, /ALTER ROLE gatetest_app[\s\S]*NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT/);
    assert.match(sqlText, /ALTER ROLE gatetest_app SET idle_in_transaction_session_timeout = '60s'/);
    assert.match(sqlText, /REVOKE CREATE ON SCHEMA public FROM gatetest_app/);
    assert.match(sqlText, /ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public[\s\S]*GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO gatetest_app/);
    const scopeCheck = verifyTransactionTenantScoping(sqlText);
    assert.equal(scopeCheck.status, 'passed');
    assert.deepEqual(scopeCheck.violations, []);

    const boot = fs.readFileSync(BOOTSTRAP_PATH, 'utf8');
    assert.match(boot, /pg-app-roles\.sql/, 'bootstrap.sh must apply scripts/new-box/pg-app-roles.sql');
  });

  it('verify-db-rls rejects malformed --migrator-role identifiers as NOT CHECKED (exit 2)', async () => {
    const bad = await verifyCli.main(['--role', 'gatetest_app', '--migrator-role', 'bad; DROP ROLE x'], PG_ENV);
    assert.equal(bad.exitCode, verifyCli.EXIT.NOT_CHECKED);
    assert.match(bad.output, /NOT CHECKED/);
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

pgSuite('GT-S.20: real PostgreSQL least-privilege role separation & default privileges proof', () => {
  const DB_NAME = 'gt_s20_roles_proof';
  const roleUrl = (role) => pg.urlFor(DB_NAME).replace('//gt@', `//${role}@`);
  const rolesSql = fs.readFileSync(ROLES_SQL_PATH, 'utf8');
  let migratorSql;
  let appSql;

  before(async () => {
    const createDb = await pg.runScript(`CREATE DATABASE ${DB_NAME};`);
    assert.equal(createDb.code, 0, createDb.err);

    // Apply twice before migrations to prove idempotency on a clean database.
    for (let i = 0; i < 2; i += 1) {
      const res = await pg.runScript(rolesSql, ['-d', DB_NAME]);
      assert.equal(res.code, 0, `pg-app-roles.sql run ${i + 1} failed: ${res.err}`);
    }

    // Run full production schema migrations as gatetest_migrator (including 0016 FORCE RLS).
    const mig = await runMigrations(fromUrl(roleUrl('gatetest_migrator'), PG_ENV), MIGRATIONS_DIR);
    assert.equal(mig.status, 'applied', JSON.stringify(mig));
    assert.ok(mig.applied.includes('0016_tenant_rls_defense_in_depth'));

    // Apply a 3rd time post-migration (re-running bootstrap on an existing DB).
    const postMig = await pg.runScript(rolesSql, ['-d', DB_NAME]);
    assert.equal(postMig.code, 0, postMig.err);

    migratorSql = createSql(roleUrl('gatetest_migrator'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '2' });
    appSql = createSql(roleUrl('gatetest_app'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '2' });
  });

  after(async () => {
    await closePools();
    pg.stop();
  });

  it('enforces exact role attributes, 60s idle_in_transaction_session_timeout, and schema CREATE separation', async () => {
    const [appRole] = await appSql`
      SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit,
             has_schema_privilege('gatetest_app', 'public', 'CREATE') AS has_create,
             has_schema_privilege('gatetest_app', 'public', 'USAGE') AS has_usage,
             pg_has_role('gatetest_app', 'gatetest_migrator', 'MEMBER') AS is_migrator_member,
             current_setting('idle_in_transaction_session_timeout') AS idle_timeout
      FROM pg_catalog.pg_roles WHERE rolname = 'gatetest_app'
    `;
    assert.equal(appRole.rolcanlogin, true);
    assert.equal(appRole.rolsuper, false);
    assert.equal(appRole.rolcreatedb, false);
    assert.equal(appRole.rolcreaterole, false);
    assert.equal(appRole.rolreplication, false);
    assert.equal(appRole.rolbypassrls, false);
    assert.equal(appRole.rolinherit, false);
    assert.equal(appRole.has_create, false);
    assert.equal(appRole.has_usage, true);
    assert.equal(appRole.is_migrator_member, false);
    assert.equal(appRole.idle_timeout, '1min');

    const [migRole] = await migratorSql`
      SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls,
             has_schema_privilege('gatetest_migrator', 'public', 'CREATE') AS has_create,
             has_schema_privilege('gatetest_migrator', 'public', 'USAGE') AS has_usage
      FROM pg_catalog.pg_roles WHERE rolname = 'gatetest_migrator'
    `;
    assert.equal(migRole.rolcanlogin, true);
    assert.equal(migRole.rolsuper, false);
    assert.equal(migRole.rolcreatedb, false);
    assert.equal(migRole.rolcreaterole, false);
    assert.equal(migRole.rolreplication, false);
    assert.equal(migRole.rolbypassrls, false);
    assert.equal(migRole.has_create, true);
    assert.equal(migRole.has_usage, true);
  });

  it('control pair: gatetest_app fails with 42501 on DDL/TRUNCATE while default privileges grant DML on future migrator tables', async () => {
    // Future table created by gatetest_migrator AFTER pg-app-roles.sql ran.
    await migratorSql`CREATE TABLE public.s20_future_probe (id SERIAL PRIMARY KEY, label TEXT NOT NULL)`;
    try {
      // ALTER DEFAULT PRIVILEGES automatically grants DML + sequence usage to gatetest_app.
      const [ins] = await appSql`INSERT INTO public.s20_future_probe (label) VALUES ('alpha') RETURNING id, label`;
      assert.equal(ins.label, 'alpha');
      const [upd] = await appSql`UPDATE public.s20_future_probe SET label = 'beta' WHERE id = ${ins.id} RETURNING label`;
      assert.equal(upd.label, 'beta');
      const [del] = await appSql`DELETE FROM public.s20_future_probe WHERE id = ${ins.id} RETURNING id`;
      assert.equal(del.id, ins.id);

      // gatetest_app MUST fail with SQLSTATE 42501 on all DDL and TRUNCATE.
      const isPermDenied = (err) => Boolean(err && err.code === '42501');
      await assert.rejects(() => appSql`CREATE TABLE public.s20_app_illegal (id INT)`, isPermDenied);
      await assert.rejects(() => appSql`ALTER TABLE public.s20_future_probe ADD COLUMN evil TEXT`, isPermDenied);
      await assert.rejects(() => appSql`DROP TABLE public.s20_future_probe`, isPermDenied);
      await assert.rejects(() => appSql`TRUNCATE TABLE public.s20_future_probe`, isPermDenied);
      await assert.rejects(
        () => appSql`CREATE FUNCTION public.s20_evil_fn() RETURNS INT LANGUAGE sql AS 'SELECT 1'`,
        isPermDenied,
      );

      // Positive control: gatetest_migrator succeeds on ALTER and DROP.
      await migratorSql`ALTER TABLE public.s20_future_probe ADD COLUMN note TEXT`;
    } finally {
      await migratorSql`DROP TABLE IF EXISTS public.s20_future_probe`;
    }
  });

  it('supports tenant-scoped RLS DML under gatetest_app and verifies + self-heals via verify-db-rls.js', async () => {
    const [, inserted] = await appSql.transaction([
      appSql`SELECT set_config('app.tenant_id', 'acme@s20.test', true)`,
      appSql`INSERT INTO public.live_scan_consents (tenant_id, target_host, granted_by) VALUES ('acme@s20.test', 'app.acme.test', 'owner') RETURNING tenant_id`,
    ]);
    assert.equal(inserted[0].tenant_id, 'acme@s20.test');

    const [, otherTenantRows] = await appSql.transaction([
      appSql`SELECT set_config('app.tenant_id', 'other@s20.test', true)`,
      appSql`SELECT * FROM public.live_scan_consents`,
    ]);
    assert.equal(otherTenantRows.length, 0);

    const dbEnv = { DATABASE_URL: roleUrl('gatetest_app'), GATETEST_DB_DRIVER: 'pg' };
    const clean = runVerifyCli(['--role', 'gatetest_app', '--migrator-role', 'gatetest_migrator', '--json'], dbEnv);
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    const cleanJson = JSON.parse(clean.stdout);
    assert.equal(cleanJson.status, 'passed');
    assert.equal(cleanJson.checkedTables, TENANT_OWNED_TABLES.length);
    assert.equal(cleanJson.schemaPrivileges.hasCreate, false);
    assert.equal(cleanJson.migratorPosture.hasCreate, true);
    assert.equal(cleanJson.migratorPosture.appIsMember, false);

    // Negative controls on --migrator-role.
    const sameRole = runVerifyCli(['--role', 'gatetest_app', '--migrator-role', 'gatetest_app', '--json'], dbEnv);
    assert.equal(sameRole.status, 1, sameRole.stdout + sameRole.stderr);
    assert.ok(JSON.parse(sameRole.stdout).violations.some((v) => v.id === verifyCli.MIGRATOR_VIOLATION_IDS.MIGRATOR_NOT_DISTINCT));

    const superMig = runVerifyCli(['--role', 'gatetest_app', '--migrator-role', 'gt', '--json'], dbEnv);
    assert.equal(superMig.status, 1, superMig.stdout + superMig.stderr);
    assert.ok(JSON.parse(superMig.stdout).violations.some((v) => v.id === verifyCli.MIGRATOR_VIOLATION_IDS.MIGRATOR_SUPERUSER));

    const missingMig = runVerifyCli(['--role', 'gatetest_app', '--migrator-role', 'no_such_migrator', '--json'], dbEnv);
    assert.equal(missingMig.status, 2, missingMig.stdout + missingMig.stderr);
    assert.equal(JSON.parse(missingMig.stdout).status, 'not_checked');

    // Drift control: introduce privilege drift, prove verify-db-rls blocks, then re-apply pg-app-roles.sql to heal.
    const drift = await pg.runScript(`
      GRANT CREATE ON SCHEMA public TO gatetest_app;
      ALTER ROLE gatetest_app BYPASSRLS;
      GRANT gatetest_migrator TO gatetest_app;
    `, ['-d', DB_NAME]);
    assert.equal(drift.code, 0, drift.err);
    const drifted = runVerifyCli(['--role', 'gatetest_app', '--migrator-role', 'gatetest_migrator', '--json'], dbEnv);
    assert.equal(drifted.status, 1, drifted.stdout + drifted.stderr);
    const driftIds = JSON.parse(drifted.stdout).violations.map((v) => v.id);
    assert.ok(driftIds.includes(VIOLATION_IDS.APP_ROLE_SCHEMA_CREATE));
    assert.ok(driftIds.includes(VIOLATION_IDS.APP_ROLE_BYPASSRLS));
    assert.ok(driftIds.includes(verifyCli.MIGRATOR_VIOLATION_IDS.APP_MEMBER_OF_MIGRATOR));

    const heal = await pg.runScript(rolesSql, ['-d', DB_NAME]);
    assert.equal(heal.code, 0, heal.err);
    const healed = runVerifyCli(['--role', 'gatetest_app', '--migrator-role', 'gatetest_migrator', '--json'], dbEnv);
    assert.equal(healed.status, 0, healed.stdout + healed.stderr);
    assert.equal(JSON.parse(healed.stdout).status, 'passed');
  });
});
