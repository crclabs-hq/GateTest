'use strict';

/**
 * GT-F.124 Part 2 real PostgreSQL 16 proof for api-key.ts, fix-recipe-store.js,
 * and scan-history-store.js using a non-superuser NOBYPASSRLS role with
 * role-level `app.rls_enforce = 'strict'` and `GATETEST_DB_POOL_MAX=1`.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const { startLocalPg } = require('../helpers/pg-local');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');
const { createSql, closePools } = require('../../website/app/lib/db-driver');
const { withTenantQuery } = require('../../website/app/lib/tenant-rls');
const recipeStore = require('../../website/app/lib/fix-recipe-store');
const historyStore = require('../../website/app/lib/scan-history-store');

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const API_KEY_FILE = path.join(ROOT, 'website', 'app', 'lib', 'api-key.ts');
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
const TENANT_A = 'tenant-a@acme.test';
const TENANT_B = 'tenant-b@other.test';

function loadApiKeyStore(sql) {
  let ts;
  try { ts = require('typescript'); } catch { ts = require(path.join(ROOT, 'website', 'node_modules', 'typescript', 'lib', 'typescript.js')); }
  const { outputText } = ts.transpileModule(fs.readFileSync(API_KEY_FILE, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: API_KEY_FILE,
  });
  const m = new Module(API_KEY_FILE, module);
  m.filename = API_KEY_FILE;
  m.paths = Module._nodeModulePaths(path.dirname(API_KEY_FILE));
  const realRequire = m.require.bind(m);
  m.require = (id) => (id === './db' ? { getDb: () => sql } : realRequire(id));
  m._compile(outputText, API_KEY_FILE);
  return m.exports;
}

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

pgSuite('GT-F.124 Part 2: api_keys, fix_recipes & scan_history RLS on real PostgreSQL 16 (poolMax=1)', () => {
  const DB_NAME = 'gt_tenant_rls_p2';
  const roleUrl = (role) => pg.urlFor(DB_NAME).replace('//gt@', `//${role}@`);
  let appSql;
  let apiKey;

  before(async () => {
    const setup = await pg.runScript(`
      CREATE ROLE gatetest_migrator_p2 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE gatetest_app_p2 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
      ALTER ROLE gatetest_app_p2 SET app.rls_enforce = 'strict';
      CREATE DATABASE ${DB_NAME} OWNER gatetest_migrator_p2;
    `);
    assert.equal(setup.code, 0, setup.err);
    const harden = await pg.runScript(`
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      ALTER SCHEMA public OWNER TO gatetest_migrator_p2;
      GRANT USAGE, CREATE ON SCHEMA public TO gatetest_migrator_p2;
      GRANT CONNECT ON DATABASE ${DB_NAME} TO gatetest_app_p2;
      GRANT USAGE ON SCHEMA public TO gatetest_app_p2;
      REVOKE CREATE ON SCHEMA public FROM gatetest_app_p2;
    `, ['-d', DB_NAME]);
    assert.equal(harden.code, 0, harden.err);
    const migratorAdapter = fromUrl(roleUrl('gatetest_migrator_p2'), PG_ENV);
    const mig = await runMigrations(migratorAdapter, MIGRATIONS_DIR);
    assert.equal(mig.status, 'applied', JSON.stringify(mig));
    assert.ok(mig.applied.includes('0016_tenant_rls_defense_in_depth'));
    gate.useAdapterForTests(migratorAdapter);
    const grant = await pg.runScript(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gatetest_app_p2;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gatetest_app_p2;
    `, ['-d', DB_NAME, '-U', 'gatetest_migrator_p2']);
    assert.equal(grant.code, 0, grant.err);
    appSql = createSql(roleUrl('gatetest_app_p2'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '1' });
    apiKey = loadApiKeyStore(appSql);
  });

  after(async () => { gate.useAdapterForTests(null); await closePools(); pg.stop(); });

  it('api_keys: Tenant A writes/reads/updates; Tenant B on same PID sees 0 rows and cannot revoke/update Tenant A', async () => {
    const [pidA] = await withTenantQuery(appSql, TENANT_A, (tx) => tx`SELECT pg_backend_pid() AS pid`);
    const createdA = await apiKey.issueApiKey({ sql: appSql, customerEmail: ' Tenant-A@Acme.Test ', name: 'ci-a', tierAllowed: 'full' });
    assert.equal(createdA.customer_email, TENANT_A);
    assert.match(createdA.plaintext, /^gt_live_/);
    await apiKey.recordApiCall({ sql: appSql, apiKeyId: createdA.id, customerEmail: TENANT_A, statusCode: 200, idempotencyKey: 'idem-a' });
    const listA1 = await apiKey.listApiKeysForEmail(TENANT_A, { sql: appSql });
    assert.equal(listA1.length, 1);
    assert.equal(listA1[0].total_calls, 1);

    const [pidB] = await withTenantQuery(appSql, TENANT_B, (tx) => tx`SELECT pg_backend_pid() AS pid`);
    assert.equal(pidA.pid, pidB.pid, 'poolMax=1 must reuse one PG backend PID');
    assert.deepEqual(await apiKey.listApiKeysForEmail(TENANT_B, { sql: appSql }), []);
    assert.equal((await apiKey.revokeApiKey({ sql: appSql, customerEmail: TENANT_B, keyId: createdA.id })).revoked, false);
    await apiKey.recordApiCall({ sql: appSql, apiKeyId: createdA.id, customerEmail: TENANT_B, statusCode: 200, idempotencyKey: 'idem-poison' });

    const [callCount] = await appSql`SELECT COUNT(*)::int AS n FROM public.api_calls WHERE api_key_id = ${createdA.id}`;
    assert.equal(callCount.n, 1, 'Tenant B must not insert api_calls rows for Tenant A key');
    assert.equal(await apiKey.findIdempotentCall(createdA.id, 'idem-poison'), null, 'Tenant B must not poison Tenant A idempotency');
    assert.ok(await apiKey.findIdempotentCall(createdA.id, 'idem-a'), 'Tenant A idempotent call must remain recorded');
    const listA2 = await apiKey.listApiKeysForEmail(TENANT_A, { sql: appSql });
    assert.equal(listA2[0].active, true);
    assert.equal(listA2[0].total_calls, 1, 'Tenant B must not increment Tenant A total_calls');
    assert.equal((await apiKey.revokeApiKey({ sql: appSql, customerEmail: TENANT_A, keyId: createdA.id })).revoked, true);
  });

  it('fix_recipes: Tenant A writes/reads; Tenant B on same PID sees 0 rows and cannot overwrite Tenant A recipe', async () => {
    const args = { sql: appSql, module: 'security', issue: 'tls disabled (js-tls)', filePath: 'src/tls.js' };
    await recipeStore.recordRecipe({ ...args, beforeContent: 'rejectUnauthorized: false\n', afterContent: 'rejectUnauthorized: true\n', confidenceDelta: 0.4, tenantId: TENANT_A });
    assert.ok(await recipeStore.lookupRecipe({ ...args, tenantId: TENANT_A }));
    assert.equal((await recipeStore.listRecipesForTenant(appSql, TENANT_A)).length, 1);
    assert.equal(Number((await recipeStore.getRecipeStats(appSql, { tenantId: TENANT_A })).total_recipes), 1);

    assert.equal(await recipeStore.lookupRecipe({ ...args, tenantId: TENANT_B }), null);
    assert.deepEqual(await recipeStore.listRecipesForTenant(appSql, TENANT_B), []);
    assert.equal(Number((await recipeStore.getRecipeStats(appSql, { tenantId: TENANT_B })).total_recipes), 0);
    await assert.rejects(
      () => recipeStore.recordRecipe({ ...args, beforeContent: 'rejectUnauthorized: false\n', afterContent: 'poisoned()\n', confidenceDelta: 0.4, tenantId: TENANT_B }),
      (err) => err && err.code === '42501',
    );
    await recipeStore.recordRecipe({ sql: appSql, module: 'security', issue: 'cookie (js-cookie)', filePath: 'src/c.js', beforeContent: 'httpOnly: false\n', afterContent: 'httpOnly: true\n', confidenceDelta: 0.4, tenantId: TENANT_B });
    assert.equal((await recipeStore.listRecipesForTenant(appSql, TENANT_A)).length, 1);
    assert.equal((await recipeStore.listRecipesForTenant(appSql, TENANT_B)).length, 1);
  });

  it('scan_history: Tenant A writes/reads; Tenant B on same PID sees 0 rows; unscoped queries fail closed on all 3 tables', async () => {
    const repoUrl = 'https://github.com/acme/shared-name';
    const savedA = await historyStore.saveScanResult({ sql: appSql, repoUrl, tier: 'full', totalIssues: 3, totalModules: 8, modules: [{ name: 'lint', status: 'failed', issues: 3 }], tenantId: TENANT_A });
    assert.ok(savedA.id);
    const recA = await historyStore.recordCompletedScan({ sql: appSql, repoUrl, tier: 'quick', scanResult: { totalIssues: 1, totalModules: 4, duration: 500, modules: [{ name: 'sec', status: 'passed', issues: 0 }] }, tenantId: TENANT_A });
    assert.equal(recA.recorded, true);
    assert.equal((await historyStore.getRepoHistory(appSql, repoUrl, 10, { tenantId: TENANT_A })).length, 2);
    assert.equal((await historyStore.listScanHistoryForTenant(appSql, TENANT_A, 10)).length, 2);

    assert.deepEqual(await historyStore.getRepoHistory(appSql, repoUrl, 10, { tenantId: TENANT_B }), []);
    assert.deepEqual(await historyStore.listScanHistoryForTenant(appSql, TENANT_B, 10), []);
    await historyStore.saveScanResult({ sql: appSql, repoUrl, tier: 'quick', totalIssues: 0, totalModules: 4, tenantId: TENANT_B });
    assert.equal((await historyStore.listScanHistoryForTenant(appSql, TENANT_A, 10)).length, 2);
    assert.equal((await historyStore.listScanHistoryForTenant(appSql, TENANT_B, 10)).length, 1);

    const [session] = await appSql`SELECT pg_backend_pid() AS pid, current_setting('app.tenant_id', true) AS tid`;
    assert.ok(!session.tid, `app.tenant_id bled onto pooled session: ${JSON.stringify(session)}`);
    assert.equal((await appSql`SELECT id FROM public.api_keys`).length, 0, 'unscoped SELECT api_keys must fail closed');
    assert.equal((await appSql`SELECT id FROM public.fix_recipes`).length, 0, 'unscoped SELECT fix_recipes must fail closed');
    assert.equal((await appSql`SELECT id FROM public.scan_history`).length, 0, 'unscoped SELECT scan_history must fail closed');
    await assert.rejects(() => appSql`INSERT INTO public.scan_history (repo_hash, tier, total_issues, total_modules, tenant_id) VALUES ('h', 'q', 0, 1, ${TENANT_A})`, (e) => e && e.code === '42501');
  });
});
