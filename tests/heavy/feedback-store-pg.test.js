// =============================================================================
// THE FEEDBACK STORE'S FIRST USE ON A REAL POSTGRES
// =============================================================================
// /api/admin/feedback asks for three reads at once. countsBySurface does not
// create the table, and PostgreSQL does not make concurrent `CREATE TABLE IF
// NOT EXISTS` safe, so on a database that had never seen the table the first
// request returned a 500. The route now calls ensureFeedbackSchema first. Found
// by tests/heavy/admin-signed-in-smoke.test.js against a real server; a fake
// that only reads statement text cannot show it.
//   - control: a read of a table that was never created fails (the premise)
//   - after ensureFeedbackSchema, the three reads the route issues together succeed
//   - ensureFeedbackSchema twice changes nothing; a write then reads back
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED, never a pass;
// GATETEST_REQUIRE_PG=1 turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');
const { runMigrations } = require(path.join(__dirname, '..', '..', 'website', 'app', 'lib', 'migrate', 'runner'));
const { fromUrl } = require(path.join(__dirname, '..', '..', 'website', 'app', 'lib', 'migrate', 'adapter'));
const gate = require(path.join(__dirname, '..', '..', 'website', 'app', 'lib', 'migrate', 'require-schema'));
/** ADR-003: the migration runner builds the schema; the store only asks the ledger. */
async function migrate(pg) {
  const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
  assert.equal((await runMigrations(adapter, path.join(__dirname, '..', '..', 'website', 'migrations', 'schema'))).status, 'applied');
  gate.useAdapterForTests(adapter);
}

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# feedback-store-pg: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

suite('feedback store on a real PostgreSQL', () => {
  after(() => { gate.useAdapterForTests(null); pg.stop(); });
  const store = require(path.join(__dirname, '..', '..', 'website', 'app', 'lib', 'feedback-store.js'));
  const sql = pg.sql;

  it('control: counting on a database that never saw the table fails', async () => {
    await assert.rejects(() => store.countsBySurface(sql, 7), /feedback_events/);
  });

  it('control: before the runner, ensureFeedbackSchema is not checked and creates nothing', async () => {
    gate.useAdapterForTests(fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' }));
    await assert.rejects(() => store.ensureFeedbackSchema(sql), (e) => e.code === 'schema_not_checked');
    assert.equal((await sql`SELECT 1 FROM information_schema.tables WHERE table_name = 'feedback_events'`).length, 0);
  });

  it('after the runner and ensureFeedbackSchema the three simultaneous reads succeed, and it is idempotent', async () => {
    await migrate(pg);
    await store.ensureFeedbackSchema(sql);
    await store.ensureFeedbackSchema(sql);
    const results = await Promise.allSettled([
      store.listRecentFeedback(sql, 10),
      store.countsBySurface(sql, 7),
      store.countsBySurface(sql, 30),
    ]);
    assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled'], JSON.stringify(results.map((r) => r.reason && r.reason.message)));
    const [t] = await pg.sql`SELECT count(*) AS n FROM pg_indexes WHERE tablename = ${'feedback_events'}`;
    assert.equal(t.n, 4, 'primary key plus the three indexes');
  });

  it('a recorded event reads back', async () => {
    await store.recordFeedback(sql, { surface: 'smoke', rating: 'up', text: 'fine' });
    const rows = await store.listRecentFeedback(sql, 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].surface, 'smoke');
  });
});
