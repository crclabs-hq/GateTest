// =============================================================================
// INSTALLATION STORE ON A REAL POSTGRES (GT-F.66 follow-up)
// =============================================================================
// tests/installation-store.test.js reads the statements' text through a
// stand-in. This file runs website/app/lib/installation-store.js over a
// throwaway PostgreSQL (tests/helpers/pg-local.js: untyped parameters like the
// Neon driver) and proves:
//   - the schema comes from the migration runner (ADR-003 stage 3b): the store asks
//     the ledger and creates nothing; on a database behind the schema it is not checked
//   - the COALESCE upsert keeps account_login when a re-install sends none
//   - the lookup prefers a matching account_login and excludes a mismatched one
//   - a row with no account_login still answers with the hint label (control)
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED, never a pass;
// GATETEST_REQUIRE_PG=1 (set by the merge gate) turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const {
  ensureInstallationsTable,
  persistInstallation,
  resolveInstallationForOwner,
} = require(path.join(ROOT, 'website', 'app', 'lib', 'installation-store.js'));
const { startLocalPg } = require('../helpers/pg-local');
const { runMigrations } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'runner'));
const { fromUrl } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'adapter'));
const gate = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'require-schema'));
const MIGRATIONS = path.join(ROOT, 'website', 'migrations', 'schema');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# installation-store-pg: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

suite('installation store on a real PostgreSQL', () => {
  const { sql } = pg;
  before(() => gate.useAdapterForTests(fromUrl(pg.url)));
  after(() => { gate.useAdapterForTests(null); pg.stop(); });

  it('before migrations the store is not checked and creates nothing (control)', async () => {
    await assert.rejects(() => ensureInstallationsTable(sql), (e) => e.code === 'schema_not_checked');
    const t = await sql`SELECT 1 FROM information_schema.tables WHERE table_name = 'installations'`;
    assert.equal(t.length, 0);
  });

  it('after the runner, the store passes its schema check and account_login exists once', async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
    await ensureInstallationsTable(sql);
    const cols = await sql`SELECT column_name FROM information_schema.columns
      WHERE table_name = 'installations' AND column_name = 'account_login'`;
    assert.equal(cols.length, 1, 'exactly one account_login column after two runs');
  });

  it('the upsert keeps account_login when a re-install sends none', async () => {
    await persistInstallation({ installationId: '100', accountLogin: 'acme', sql });
    await persistInstallation({ installationId: '100', setupAction: 'update', sql });
    const [row] = await sql`SELECT account_login, setup_action FROM installations WHERE installation_id = '100'`;
    assert.equal(row.account_login, 'acme');
    assert.equal(row.setup_action, 'update');
  });

  it('the lookup prefers a matching account_login (trusted label), case-insensitively', async () => {
    await persistInstallation({ installationId: '200', customerLogin: 'bob', sql });
    await persistInstallation({ installationId: '201', accountLogin: 'Bob', sql });
    const r = await resolveInstallationForOwner({ owner: 'bob', sql });
    assert.deepEqual(r, { state: 'found', installationId: '201', source: 'store_account_login' });
  });

  it('a row whose account_login names someone else is excluded, even if customer_login matches', async () => {
    await persistInstallation({ installationId: '300', customerLogin: 'carol', accountLogin: 'mallory', sql });
    const r = await resolveInstallationForOwner({ owner: 'carol', sql });
    assert.deepEqual(r, { state: 'none' });
  });

  it('a row with no account_login still answers, with the hint label (control)', async () => {
    await persistInstallation({ installationId: '400', customerLogin: 'dave', sql });
    const r = await resolveInstallationForOwner({ owner: 'dave', sql });
    assert.deepEqual(r, { state: 'found', installationId: '400', source: 'store_customer_login' });
  });
});
