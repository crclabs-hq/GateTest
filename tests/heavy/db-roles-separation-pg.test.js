'use strict';

// GT-S.20 heavy real-PostgreSQL least-privilege role separation, ownership transfer,
// global function default revoke, drift self-heal, fail-closed indirect grants, and CLI proof.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { startLocalPg } = require('../helpers/pg-local');
const { TENANT_OWNED_TABLES, VIOLATION_IDS, verifyTransactionTenantScoping } = require('../../src/core/db-rls-verifier');
const verifyCli = require('../../scripts/ops/verify-db-rls');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const { createSql, closePools } = require('../../website/app/lib/db-driver');

const ROOT = path.resolve(__dirname, '..', '..');
const ROLES_SQL_PATH = path.join(ROOT, 'website', 'migrations', 'roles', 'pg-app-roles.sql');
const BOOTSTRAP_PATH = path.join(ROOT, 'scripts', 'new-box', 'bootstrap.sh');
const MIGRATIONS_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const CLI_SCRIPT = path.join(ROOT, 'scripts', 'ops', 'verify-db-rls.js');
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
const isPermDenied = (err) => Boolean(err && err.code === '42501');

function runVerifyCli(args, env) {
  return spawnSync(process.execPath, [CLI_SCRIPT, ...args], {
    cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000,
  });
}

describe('GT-S.20: pg-app-roles.sql contract & opt-in bootstrap wiring', () => {
  it('enforces least-privilege attributes, global function default revoke, zero passwords, and opt-in bootstrap gate', () => {
    const sqlText = fs.readFileSync(ROLES_SQL_PATH, 'utf8');
    assert.doesNotMatch(sqlText, /PASSWORD\s+'/i, 'peer-auth roles must not embed passwords');
    assert.match(sqlText, /ALTER ROLE gatetest_migrator[\s\S]*NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
    assert.match(sqlText, /ALTER ROLE gatetest_app[\s\S]*NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT/);
    assert.match(sqlText, /ALTER ROLE gatetest_app SET idle_in_transaction_session_timeout = '60s'/);
    assert.match(sqlText, /REVOKE CREATE ON SCHEMA public FROM gatetest_app/);
    assert.match(sqlText, /ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator IN SCHEMA public[\s\S]*GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO gatetest_app/);
    assert.match(sqlText, /ALTER DEFAULT PRIVILEGES FOR ROLE gatetest_migrator\s+REVOKE ALL ON FUNCTIONS FROM PUBLIC/);
    const scopeCheck = verifyTransactionTenantScoping(sqlText);
    assert.equal(scopeCheck.status, 'passed');
    assert.deepEqual(scopeCheck.violations, []);

    const boot = fs.readFileSync(BOOTSTRAP_PATH, 'utf8');
    assert.match(boot, /if \[ "\$\{GATETEST_PG_SPLIT_ROLES:-0\}" = "1" \]; then\n\s+pgsu -d "\$DB_NAME" -f - < "\$REPO_ROOT\/website\/migrations\/roles\/pg-app-roles\.sql"\nfi/);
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
  const execDb = (sql, extra = []) => pg.runScript(sql, ['-d', DB_NAME, ...extra]);
  let migratorSql;
  let appSql;

  before(async () => {
    // Default bootstrap path (GATETEST_PG_SPLIT_ROLES=0): gatetest keeps public schema access.
    const initDb = await pg.runScript(`CREATE ROLE gatetest LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; CREATE DATABASE ${DB_NAME} OWNER gatetest;`);
    assert.equal(initDb.code, 0, initDb.err);
    assert.equal((await execDb(`REVOKE ALL ON DATABASE ${DB_NAME} FROM PUBLIC; REVOKE ALL ON SCHEMA public FROM PUBLIC;`)).code, 0);

    // Pre-existing objects owned by gatetest (proves default bootstrap keeps gatetest working) AND superuser (gt).
    const preGt = await execDb(`
      CREATE TABLE public.legacy_gt_tbl (id SERIAL PRIMARY KEY, label TEXT NOT NULL);
      INSERT INTO public.legacy_gt_tbl (label) VALUES ('from-gt');
      CREATE VIEW public.legacy_gt_view AS SELECT id, label FROM public.legacy_gt_tbl;
      CREATE SEQUENCE public.legacy_gt_seq;
      CREATE FUNCTION public.legacy_gt_fn() RETURNS INT LANGUAGE sql AS 'SELECT 42';
    `, ['-U', 'gatetest']);
    assert.equal(preGt.code, 0, `default bootstrap broke gatetest: ${preGt.err}`);
    const preSu = await execDb(`
      CREATE TABLE public.legacy_su_tbl (id SERIAL PRIMARY KEY, label TEXT NOT NULL);
      INSERT INTO public.legacy_su_tbl (label) VALUES ('from-su');
      CREATE SEQUENCE public.legacy_su_seq;
    `);
    assert.equal(preSu.code, 0, preSu.err);

    for (let i = 0; i < 2; i += 1) {
      const res = await execDb(rolesSql);
      assert.equal(res.code, 0, `pg-app-roles.sql run ${i + 1} failed: ${res.err}`);
    }
    const mig = await runMigrations(fromUrl(roleUrl('gatetest_migrator'), PG_ENV), MIGRATIONS_DIR);
    assert.equal(mig.status, 'applied', JSON.stringify(mig));
    assert.ok(mig.applied.includes('0016_tenant_rls_defense_in_depth'));
    assert.equal((await execDb(rolesSql)).code, 0);

    migratorSql = createSql(roleUrl('gatetest_migrator'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '2' });
    appSql = createSql(roleUrl('gatetest_app'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '2' });
  });

  after(async () => {
    await closePools();
    pg.stop();
  });

  it('enforces role attributes, transfers pre-existing gatetest/superuser objects, and revokes existing routine EXECUTE', async () => {
    const [appRole] = await appSql`
      SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit,
             has_schema_privilege('gatetest_app', 'public', 'CREATE') AS has_create,
             has_schema_privilege('gatetest_app', 'public', 'USAGE') AS has_usage,
             has_database_privilege('gatetest_app', current_database(), 'TEMP') AS has_temp,
             pg_has_role('gatetest_app', 'gatetest_migrator', 'MEMBER') AS is_migrator_member,
             current_setting('idle_in_transaction_session_timeout') AS idle_timeout
      FROM pg_catalog.pg_roles WHERE rolname = 'gatetest_app'`;
    assert.deepEqual(
      [appRole.rolcanlogin, appRole.rolsuper, appRole.rolcreatedb, appRole.rolcreaterole, appRole.rolreplication,
        appRole.rolbypassrls, appRole.rolinherit, appRole.has_create, appRole.has_usage, appRole.has_temp,
        appRole.is_migrator_member, appRole.idle_timeout],
      [true, false, false, false, false, false, false, false, true, false, false, '1min'],
    );
    const [migRole] = await migratorSql`
      SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls,
             has_schema_privilege('gatetest_migrator', 'public', 'CREATE') AS has_create,
             has_schema_privilege('gatetest_migrator', 'public', 'USAGE') AS has_usage
      FROM pg_catalog.pg_roles WHERE rolname = 'gatetest_migrator'`;
    assert.deepEqual(
      [migRole.rolcanlogin, migRole.rolsuper, migRole.rolcreatedb, migRole.rolcreaterole,
        migRole.rolreplication, migRole.rolbypassrls, migRole.has_create, migRole.has_usage],
      [true, false, false, false, false, false, true, true],
    );

    const owners = await migratorSql`
      SELECT c.relname, pg_get_userbyid(c.relowner) AS owner
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY(${['legacy_gt_tbl', 'legacy_gt_view', 'legacy_gt_seq', 'legacy_su_tbl', 'legacy_su_seq']})`;
    assert.equal(owners.length, 5);
    assert.ok(owners.every((r) => r.owner === 'gatetest_migrator'), JSON.stringify(owners));

    assert.equal((await migratorSql`SELECT label FROM public.legacy_gt_tbl`)[0].label, 'from-gt');
    assert.equal((await migratorSql`SELECT label FROM public.legacy_su_tbl`)[0].label, 'from-su');
    await migratorSql`ALTER TABLE public.legacy_gt_tbl ADD COLUMN migrated_gt BOOLEAN DEFAULT true`;
    await migratorSql`ALTER TABLE public.legacy_su_tbl ADD COLUMN migrated_su BOOLEAN DEFAULT true`;
    assert.equal((await appSql`SELECT label FROM public.legacy_gt_tbl`)[0].label, 'from-gt');
    await assert.rejects(() => appSql`ALTER TABLE public.legacy_gt_tbl ADD COLUMN evil TEXT`, isPermDenied);

    const [fnPriv] = await migratorSql`SELECT has_function_privilege('public', 'public.legacy_gt_fn()', 'EXECUTE') AS p, has_function_privilege('gatetest_app', 'public.legacy_gt_fn()', 'EXECUTE') AS a`;
    assert.deepEqual([fnPriv.p, fnPriv.a], [false, false]);
    await assert.rejects(() => appSql`SELECT public.legacy_gt_fn()`, isPermDenied);
  });

  it('control pair: gatetest_app gets DML on future tables, fails 42501 on DDL/TRUNCATE and future functions', async () => {
    await migratorSql`CREATE TABLE public.s20_future_probe (id SERIAL PRIMARY KEY, label TEXT NOT NULL)`;
    await migratorSql`CREATE FUNCTION public.s20_future_fn() RETURNS INT LANGUAGE sql AS 'SELECT 7'`;
    try {
      const [ins] = await appSql`INSERT INTO public.s20_future_probe (label) VALUES ('alpha') RETURNING id, label`;
      assert.equal(ins.label, 'alpha');
      const [upd] = await appSql`UPDATE public.s20_future_probe SET label = 'beta' WHERE id = ${ins.id} RETURNING label`;
      assert.equal(upd.label, 'beta');
      const [del] = await appSql`DELETE FROM public.s20_future_probe WHERE id = ${ins.id} RETURNING id`;
      assert.equal(del.id, ins.id);

      await assert.rejects(() => appSql`CREATE TABLE public.s20_app_illegal (id INT)`, isPermDenied);
      await assert.rejects(() => appSql`ALTER TABLE public.s20_future_probe ADD COLUMN evil TEXT`, isPermDenied);
      await assert.rejects(() => appSql`DROP TABLE public.s20_future_probe`, isPermDenied);
      await assert.rejects(() => appSql`TRUNCATE TABLE public.s20_future_probe`, isPermDenied);
      await assert.rejects(() => appSql`CREATE FUNCTION public.s20_evil_fn() RETURNS INT LANGUAGE sql AS 'SELECT 1'`, isPermDenied);

      const [fnPriv] = await migratorSql`SELECT has_function_privilege('public', 'public.s20_future_fn()', 'EXECUTE') AS p, has_function_privilege('gatetest_app', 'public.s20_future_fn()', 'EXECUTE') AS a`;
      assert.deepEqual([fnPriv.p, fnPriv.a], [false, false]);
      await assert.rejects(() => appSql`SELECT public.s20_future_fn()`, isPermDenied);
      assert.equal((await migratorSql`SELECT public.s20_future_fn() AS v`)[0].v, 7);
      await migratorSql`ALTER TABLE public.s20_future_probe ADD COLUMN note TEXT`;
    } finally {
      await migratorSql`DROP FUNCTION IF EXISTS public.s20_future_fn()`;
      await migratorSql`DROP TABLE IF EXISTS public.s20_future_probe`;
    }
  });

  it('verifies RLS, catches MIGRATOR_REPLICATION + missing-role MIGRATOR_SUPERUSER, heals TEMP/role drift, and fails closed on indirect grants', async () => {
    const [, inserted] = await appSql.transaction([
      appSql`SELECT set_config('app.tenant_id', 'acme@s20.test', true)`,
      appSql`INSERT INTO public.live_scan_consents (tenant_id, target_host, granted_by) VALUES ('acme@s20.test', 'app.acme.test', 'owner') RETURNING tenant_id`,
    ]);
    assert.equal(inserted[0].tenant_id, 'acme@s20.test');
    const [, otherRows] = await appSql.transaction([
      appSql`SELECT set_config('app.tenant_id', 'other@s20.test', true)`,
      appSql`SELECT * FROM public.live_scan_consents`,
    ]);
    assert.equal(otherRows.length, 0);

    const dbEnv = { DATABASE_URL: roleUrl('gatetest_app'), GATETEST_DB_DRIVER: 'pg' };
    const cli = (role, mig, expectCode) => {
      const r = runVerifyCli(['--role', role, '--migrator-role', mig, '--json'], dbEnv);
      assert.equal(r.status, expectCode, r.stdout + r.stderr);
      return JSON.parse(r.stdout);
    };

    const clean = cli('gatetest_app', 'gatetest_migrator', 0);
    assert.equal(clean.status, 'passed');
    assert.equal(clean.checkedTables, TENANT_OWNED_TABLES.length);
    assert.equal(clean.schemaPrivileges.hasCreate, false);
    assert.equal(clean.migratorPosture.hasCreate, true);
    assert.equal(clean.migratorPosture.rolreplication, false);

    assert.ok(cli('gatetest_app', 'gatetest_app', 1).violations.some((v) => v.id === verifyCli.MIGRATOR_VIOLATION_IDS.MIGRATOR_NOT_DISTINCT));
    assert.ok(cli('gatetest_app', 'gt', 1).violations.some((v) => v.id === verifyCli.MIGRATOR_VIOLATION_IDS.MIGRATOR_SUPERUSER));
    assert.ok(cli('no_such_app', 'gt', 1).violations.some((v) => v.id === verifyCli.MIGRATOR_VIOLATION_IDS.MIGRATOR_SUPERUSER));
    assert.equal(cli('gatetest_app', 'no_such_migrator', 2).status, 'not_checked');

    // Drift & heal: CREATE, BYPASSRLS, direct membership, TEMP, and MIGRATOR_REPLICATION.
    const drift = await execDb(`
      GRANT CREATE ON SCHEMA public TO gatetest_app; ALTER ROLE gatetest_app BYPASSRLS;
      GRANT gatetest_migrator TO gatetest_app; GRANT TEMPORARY ON DATABASE ${DB_NAME} TO gatetest_app;
      ALTER ROLE gatetest_migrator REPLICATION;
    `);
    assert.equal(drift.code, 0, drift.err);
    const driftIds = cli('gatetest_app', 'gatetest_migrator', 1).violations.map((v) => v.id);
    for (const id of [VIOLATION_IDS.APP_ROLE_SCHEMA_CREATE, VIOLATION_IDS.APP_ROLE_BYPASSRLS,
      verifyCli.MIGRATOR_VIOLATION_IDS.APP_MEMBER_OF_MIGRATOR, verifyCli.MIGRATOR_VIOLATION_IDS.MIGRATOR_REPLICATION]) {
      assert.ok(driftIds.includes(id), `expected ${id} in ${JSON.stringify(driftIds)}`);
    }
    assert.equal((await execDb(rolesSql)).code, 0);
    assert.equal((await appSql`SELECT has_database_privilege('gatetest_app', current_database(), 'TEMP') AS t`)[0].t, false);
    assert.equal(cli('gatetest_app', 'gatetest_migrator', 0).status, 'passed');

    // Fail-closed on indirect migrator membership and privileged-role membership.
    assert.equal((await execDb('CREATE ROLE s20_mid; GRANT gatetest_migrator TO s20_mid; GRANT s20_mid TO gatetest_app;')).code, 0);
    const indirectRes = await execDb(rolesSql);
    assert.notEqual(indirectRes.code, 0, 'indirect membership must fail closed');
    assert.match(indirectRes.err, /indirect membership in gatetest_migrator/);
    assert.equal((await execDb('REVOKE s20_mid FROM gatetest_app; DROP ROLE s20_mid;')).code, 0);

    assert.equal((await execDb('GRANT gt TO gatetest_app;')).code, 0);
    const privRes = await execDb(rolesSql);
    assert.notEqual(privRes.code, 0, 'superuser membership must fail closed');
    assert.match(privRes.err, /membership in privileged role "gt"/);
    assert.equal((await execDb('REVOKE gt FROM gatetest_app;')).code, 0);
    assert.equal((await execDb(rolesSql)).code, 0);
  });
});
