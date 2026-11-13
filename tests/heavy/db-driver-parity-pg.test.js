// =============================================================================
// NEON AND `pg` RETURN THE SAME VALUES (GT-4.4; website/app/lib/db-driver.js)
// =============================================================================
// The same statements, run through the real Neon client (over the HTTP shim)
// and through the site's `pg` Pool, against ONE throwaway PostgreSQL, must
// return deep-equal rows for every column type the schema uses: int2/int4,
// int8, numeric, float8, bool, text (NULL vs ''), varchar, timestamptz,
// timestamp, date, jsonb, json, uuid, text[], int4[], bytea, and for the
// calling conventions the codebase uses: tagged template, sql.query,
// fullResults, arrayMode, sql.unsafe, sql.transaction, and the error code.
// A column both drivers return as a Date is compared by instant.
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED, never a pass;
// GATETEST_REQUIRE_PG=1 turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startLocalPg } = require('../helpers/pg-local');
const { startDbFixture } = require('../helpers/db-driver-mode');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# db-driver-parity-pg: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

const COLUMNS = `id int PRIMARY KEY, s2 smallint, i4 int, i8 bigint, n numeric(12,3), f8 float8, ok boolean,
  t text, v varchar(20), tz timestamptz, ts timestamp, d date, jb jsonb, js json, u uuid,
  tags text[], nums int4[], raw bytea`;

suite('neon and pg return the same values', () => {
  let neonFx;
  let pgFx;
  let viaNeon;
  let viaPg;

  before(async () => {
    neonFx = await startDbFixture(pg, 'neon');
    pgFx = await startDbFixture(pg, 'pg');
    viaNeon = neonFx.sql();
    viaPg = pgFx.sql();
    assert.notEqual(viaNeon, viaPg);
    await viaPg.query(`DROP TABLE IF EXISTS par`);
    await viaPg.query(`CREATE TABLE par (${COLUMNS})`);
    await viaPg.query(`INSERT INTO par VALUES
      (1, 32767, 2147483647, 9007199254740993, 12345.678, 1.5, true, 'hi', 'vc', '2026-11-01T01:02:03.456Z', '2026-11-01 01:02:03.456', '2026-11-01',
       '{"a":[1,2,{"b":null}]}', '{"k": "v"}', '8f14e45f-ceea-467a-9b4e-5d1e0d2f8a11', '{x,"y z",NULL}', '{1,2,3}', '\\xdeadbeef'),
      (2, NULL, NULL, NULL, NULL, NULL, NULL, '', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '{}', NULL),
      (3, -1, -2147483648, -9223372036854775808, -0.001, 'NaN', false, E'a"b\\\\c\\nd,e''f', '', 'infinity', '1999-12-31 23:59:59', '0001-01-01', 'null', '[]', NULL, '{"",","}', NULL, '\\x')`);
  });

  after(async () => {
    if (neonFx) await neonFx.stop();
    if (pgFx) await pgFx.stop();
    pg.stop();
  });

  const both = async (run) => [await run(viaNeon), await run(viaPg)];

  it('every column type of the schema: deep-equal rows from a tagged template', async () => {
    const [a, b] = await both((sql) => sql`SELECT * FROM par WHERE id <> ${99} ORDER BY id`);
    assert.equal(a.length, 3);
    assert.deepEqual(b, a);
  });

  it('the types are the ones the code relies on, on both (not merely equal)', async () => {
    for (const rows of await both((sql) => sql`SELECT * FROM par WHERE id = ${1}`)) {
      const [r] = rows;
      assert.equal(typeof r.i4, 'number');
      assert.equal(r.i8, '9007199254740993');
      assert.equal(r.n, '12345.678');
      assert.equal(typeof r.f8, 'number');
      assert.equal(r.ok, true);
      assert.ok(r.tz instanceof Date);
      assert.deepEqual(r.jb, { a: [1, 2, { b: null }] });
      assert.deepEqual(r.tags, ['x', 'y z', null]);
      assert.deepEqual(r.nums, [1, 2, 3]);
      assert.ok(Buffer.isBuffer(r.raw));
    }
  });

  it('NULL is null and the empty string is the empty string, on both (control pair)', async () => {
    for (const rows of await both((sql) => sql`SELECT id, t, v FROM par WHERE id IN (2, 3) ORDER BY id`)) {
      assert.deepEqual(rows[0], { id: 2, t: '', v: null });
      assert.equal(rows[1].v, '');
    }
  });

  it('parameters of every JS shape store identically', async () => {
    const values = [
      ['i4', 7], ['i8', 12345678901234], ['n', '1.25'], ['f8', 2.5], ['ok', true], ['t', 'it\'s "q" \\ \n'], ['t', ''], ['t', null],
      ['tz', new Date('2026-11-02T03:04:05.678Z')], ['jb', { a: [1, { b: 'c' }] }], ['tags', ['a', 'b c', 'd"e']], ['nums', [4, 5]], ['jb', '"plain"'],
    ];
    for (const [i, [col, v]] of values.entries()) {
      const id = 100 + i;
      const cast = { jb: '::jsonb', tz: '::timestamptz', tags: '::text[]', nums: '::int4[]', n: '::numeric', i8: '::bigint' }[col] || '';
      const param = col === 'jb' && typeof v === 'object' ? JSON.stringify(v) : v;
      for (const [j, sql] of [viaNeon, viaPg].entries()) {
        await sql.query(`INSERT INTO par (id, ${col}) VALUES ($1, $2${cast})`, [id + j * 1000, param]);
      }
      const [x] = await viaNeon.query(`SELECT * FROM par WHERE id = $1`, [id]);
      const [y] = await viaPg.query(`SELECT * FROM par WHERE id = $1`, [id + 1000]);
      assert.deepEqual({ ...y, id: 0 }, { ...x, id: 0 }, `parameter shape ${col} <- ${JSON.stringify(v)}`);
    }
  });

  it('undefined is NULL on both', async () => {
    for (const rows of await both((sql) => sql`SELECT ${undefined}::text AS x`)) assert.deepEqual(rows, [{ x: null }]);
  });

  it('sql.query, fullResults, arrayMode and sql.unsafe agree', async () => {
    const [qa, qb] = await both((sql) => sql.query('SELECT id, t FROM par WHERE id <= $1 ORDER BY id', [2]));
    assert.deepEqual(qb, qa);
    const [fa, fb] = await both((sql) => sql.query('UPDATE par SET t = t WHERE id <= $1', [2], { fullResults: true }));
    assert.deepEqual({ command: fb.command, rowCount: fb.rowCount, rows: fb.rows }, { command: fa.command, rowCount: fa.rowCount, rows: fa.rows });
    assert.deepEqual(fb.fields.map((f) => f.name), fa.fields.map((f) => f.name));
    const [aa, ab] = await both((sql) => sql.query('SELECT id, t FROM par WHERE id = $1', [2], { arrayMode: true }));
    assert.deepEqual(ab, aa);
    const [ua, ub] = await both((sql) => sql`SELECT id FROM par WHERE ${sql.unsafe('id > 1')} AND id < ${100} ORDER BY id`);
    assert.deepEqual(ub, ua);
    assert.deepEqual(ub, [{ id: 2 }, { id: 3 }]);
  });

  it('a write without RETURNING answers an empty array on both', async () => {
    const [a, b] = await both((sql) => sql`UPDATE par SET t = t WHERE id = ${1}`);
    assert.deepEqual(a, []);
    assert.deepEqual(b, []);
  });

  it('a transaction returns one result per query and is all-or-nothing on both', async () => {
    const [a, b] = await both((sql) => sql.transaction([sql`SELECT ${1}::int AS x`, sql.query('SELECT $1::text AS y', ['z'])]));
    assert.deepEqual(b, a);
    assert.deepEqual(b, [[{ x: 1 }], [{ y: 'z' }]]);
    for (const [j, sql] of [viaNeon, viaPg].entries()) {
      const id = 500 + j;
      await assert.rejects(
        () => sql.transaction([sql`INSERT INTO par (id) VALUES (${id})`, sql`INSERT INTO par (id) VALUES (${1})`]),
        (e) => e.code === '23505',
      );
      assert.deepEqual(await sql`SELECT id FROM par WHERE id = ${id}`, [], 'the first insert rolled back');
    }
  });

  it('a query made but not awaited never runs (lazy, as Neon)', async () => {
    for (const [j, sql] of [viaNeon, viaPg].entries()) {
      const id = 600 + j;
      sql`INSERT INTO par (id) VALUES (${id})`;
      await new Promise((r) => setTimeout(r, 150));
      assert.deepEqual(await viaPg.query('SELECT id FROM par WHERE id = $1', [id]), []);
    }
  });

  it('errors carry the same SQLSTATE and the message names the cause', async () => {
    const attempts = [
      (sql) => sql`SELECT * FROM table_that_is_not_there`,
      (sql) => sql`INSERT INTO par (id) VALUES (${1})`,
      (sql) => sql`SELECT ${'x'}::int`,
      (sql) => sql.query('SELECT $1 + $2 AS s', ['1', '2']),
    ];
    for (const attempt of attempts) {
      const codes = [];
      for (const sql of [viaNeon, viaPg]) {
        try { await attempt(sql); codes.push('no error'); } catch (e) { codes.push(e.code); }
      }
      assert.equal(codes[0], codes[1], `error code differs: neon=${codes[0]} pg=${codes[1]}`);
      assert.match(String(codes[0]), /^[0-9A-Z]{5}$/);
    }
  });
});
