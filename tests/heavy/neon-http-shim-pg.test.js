// =============================================================================
// THE SITE'S SQL CONTRACT, ON EITHER DRIVER (website/app/lib/db-driver.js)
// =============================================================================
// GT_DB_DRIVER unset | neon : the REAL Neon client against the HTTP shim
//   (tests/helpers/neon-http-shim.js) over a throwaway PostgreSQL.
// GT_DB_DRIVER=pg           : the site's `pg` Pool against the same PostgreSQL.
// The assertions below are identical in both modes (GT-4.4: the same suite is
// green on both drivers); only the shim's own bookkeeping is neon-only.
// tests/heavy/admin-signed-in-smoke.test.js runs the built site against a real
// PostgreSQL through this shim, so the shim must not misreport a value. This
// file points the REAL @neondatabase/serverless client at it (neonConfig.
// fetchEndpoint) and checks what the app relies on:
//   - the client's own type parsing gets the right OIDs: int4 -> number, int8 /
//     numeric stay strings (a 64-zero hash is not 0), bool, jsonb -> object,
//     timestamptz -> Date, text[] -> array
//   - NULL is null and '' is '' (control pair)
//   - a transaction is all-or-nothing (a failing second statement rolls back the first)
//   - a SQL error arrives as a NeonDbError carrying the SQLSTATE (23505, 42P01)
//   - rowCount / command for writes
//   - untyped parameters behave as on Neon (a cast-needing statement fails the same way)
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED, never a pass;
// GATETEST_REQUIRE_PG=1 turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startLocalPg } = require('../helpers/pg-local');
const { startDbFixture, driverMode } = require('../helpers/db-driver-mode');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# neon-http-shim-pg: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

suite('the site SQL contract, on the selected driver', () => {
  const mode = driverMode();
  let fixture;
  let sql;

  before(async () => {
    fixture = await startDbFixture(pg, mode);
    sql = fixture.sql();
    await sql`CREATE TABLE shim_t (id int PRIMARY KEY, big bigint, n numeric, ok boolean, doc jsonb, at timestamptz, tags text[], note text, hash text)`;
  });

  after(async () => {
    if (fixture) await fixture.stop();
    pg.stop();
  });

  it('parses values by the server-reported type, not by guess', async () => {
    const zeros = '0'.repeat(64);
    await sql`INSERT INTO shim_t VALUES (1, 9007199254740993, 1.50, true, ${'{"a":[1,2]}'}::jsonb, '2026-11-01T01:02:03Z', ${'{x,"y z"}'}::text[], 'hi', ${zeros})`;
    const [r] = await sql`SELECT * FROM shim_t WHERE id = ${1}`;
    assert.equal(r.id, 1);
    assert.equal(typeof r.id, 'number');
    assert.equal(r.big, '9007199254740993', 'int8 must stay a string: a number would lose the last digit');
    assert.equal(r.n, '1.50');
    assert.equal(r.ok, true);
    assert.deepEqual(r.doc, { a: [1, 2] });
    assert.ok(r.at instanceof Date);
    assert.equal(r.at.toISOString(), '2026-11-01T01:02:03.000Z');
    assert.deepEqual(r.tags, ['x', 'y z']);
    assert.equal(r.hash, zeros, 'a 64-zero hash is text, not 0');
    if (fixture.shim) assert.deepEqual(fixture.shim.stats.unknownTypes, [], 'no column type fell back to text');
  });

  it('NULL is null and the empty string is the empty string (control pair)', async () => {
    await sql`INSERT INTO shim_t (id, note) VALUES (2, ${''}), (3, ${null})`;
    const rows = await sql`SELECT id, note FROM shim_t WHERE id IN (2, 3) ORDER BY id`;
    assert.deepEqual(rows, [{ id: 2, note: '' }, { id: 3, note: null }]);
  });

  it('carries awkward text intact: quotes, backslashes, newlines, commas', async () => {
    const tricky = 'a"b\\c\nd,e\'f\tg';
    await sql`INSERT INTO shim_t (id, note) VALUES (4, ${tricky})`;
    const [r] = await sql`SELECT note FROM shim_t WHERE id = 4`;
    assert.equal(r.note, tricky);
  });

  it('reports rowCount and command for writes (fullResults)', async () => {
    const upd = await sql.query('UPDATE shim_t SET ok = $1 WHERE id IN (2, 3)', ['true'], { fullResults: true });
    assert.equal(upd.command, 'UPDATE');
    assert.equal(upd.rowCount, 2);
    const none = await sql.query('UPDATE shim_t SET ok = $1 WHERE id = 999', ['true'], { fullResults: true });
    assert.equal(none.rowCount, 0);
    const ret = await sql.query('INSERT INTO shim_t (id) VALUES (5) RETURNING id', [], { fullResults: true });
    assert.equal(ret.rowCount, 1);
    assert.deepEqual(ret.rows, [{ id: 5 }]);
  });

  it('a transaction is all-or-nothing', async () => {
    await assert.rejects(
      () => sql.transaction([
        sql`INSERT INTO shim_t (id) VALUES (10)`,
        sql`INSERT INTO shim_t (id) VALUES (1)`,
      ]),
      (e) => e.code === '23505',
    );
    const rows = await sql`SELECT id FROM shim_t WHERE id = 10`;
    assert.deepEqual(rows, [], 'the first insert was rolled back with the failing second');
    const out = await sql.transaction([sql`INSERT INTO shim_t (id) VALUES (11)`, sql`SELECT id FROM shim_t WHERE id = 11`]);
    assert.deepEqual(out[1], [{ id: 11 }]);
  });

  it('a SQL error reaches the caller with its SQLSTATE', async () => {
    await assert.rejects(() => sql`SELECT * FROM table_that_is_not_there`, (e) => e.code === '42P01' && /table_that_is_not_there/.test(e.message));
    await assert.rejects(() => sql`INSERT INTO shim_t (id) VALUES (${1})`, (e) => e.code === '23505');
  });

  it('parameters are untyped as on Neon: a cast is required where the type cannot be inferred', async () => {
    await assert.rejects(() => sql.query('SELECT $1 + $2 AS s', ['1', '2']), (e) => typeof e.code === 'string');
    const [r] = await sql.query('SELECT $1::int + $2::int AS s', ['1', '2']);
    assert.equal(r.s, 3);
  });

  it('really used the driver under test (positive control)', async () => {
    const { driverFor } = require('../../website/app/lib/db-driver.js');
    assert.equal(driverFor(fixture.url), mode, 'the URL must select the driver this run claims to test');
    const seen = await fixture.proof();
    assert.ok(seen >= (mode === 'neon' ? 8 : 1), `traffic seen by the ${mode} driver: ${seen}`);
  });
});
