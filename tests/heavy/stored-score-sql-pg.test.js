// =============================================================================
// THE STORED-SCORE RULE AS SQL, ON A REAL POSTGRES (GT-F.90)
// =============================================================================
// gate-verdict.js holds the withhold rule twice: `storedScoreForRead` (JS, one
// row) and `storedScoreReadableSql` (one boolean expression the aggregates
// embed). tests/gt-f90-stored-score-readers.test.js proves each reader uses
// the SQL text; this file proves the SQL text MEANS the JS rule, by running it
// on a real, throwaway PostgreSQL over the same fixtures
// (tests/helpers/stored-score-fixtures.js) and comparing it row by row with
// the JS answer and with the hand-written `readable` of each fixture.
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED: the skip
// carries the reason, nothing passes silently.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { startLocalPg } = require('../helpers/pg-local');
const gv = require('../../website/app/lib/gate-verdict');
const { FIXTURES } = require('../helpers/stored-score-fixtures');

const pg = startLocalPg();
const skip = pg.available ? false : `NOT CHECKED — ${pg.reason}`;
if (skip) process.stdout.write(`# stored-score-sql-pg: ${skip}\n`);

// A statement with no bind values: the tagged-template call with one string.
const raw = (sql, text) => sql(Object.assign([text], { raw: [text] }));

describe('storedScoreReadableSql on a real PostgreSQL', { skip }, () => {
  const sql = pg.available ? pg.sql : null;

  before(async () => {
    await raw(sql, 'CREATE TABLE scans (id INT PRIMARY KEY, status TEXT, score INT, results JSONB)');
    for (let i = 0; i < FIXTURES.length; i += 1) {
      const { status, score, results } = FIXTURES[i].row;
      const json = results === null || results === undefined ? null : JSON.stringify(results);
      await sql`INSERT INTO scans (id, status, score, results) VALUES (${i}::int, ${status}, ${score}::int, ${json}::jsonb)`;
    }
  });
  after(() => { if (pg.available) pg.stop(); });

  it('the statement parses and runs; every fixture row is answered', async () => {
    const rows = await raw(sql, `SELECT id, ${gv.storedScoreReadableSql()} AS readable FROM scans ORDER BY id`);
    assert.equal(rows.length, FIXTURES.length);
  });

  it('SQL equals the JS rule and the hand-written answer on every fixture row', async () => {
    const rows = await raw(sql, `SELECT id, ${gv.storedScoreReadableSql()} AS readable FROM scans ORDER BY id`);
    FIXTURES.forEach((f, i) => {
      const js = gv.storedScoreForRead(f.row) !== null;
      assert.equal(rows[i].id, i);
      assert.equal(rows[i].readable === true, js, `SQL vs JS: ${f.name}`);
      assert.equal(rows[i].readable === true, f.readable, `SQL vs fixture: ${f.name}`);
    });
  });

  it('the predicate is never NULL (a NULL would drop the row from NOT <predicate> counts)', async () => {
    const rows = await raw(sql, `SELECT COUNT(*)::int AS n FROM scans WHERE (${gv.storedScoreReadableSql()}) IS NULL`);
    assert.equal(rows[0].n, 0);
  });

  it('an aliased form runs against an aliased table', async () => {
    const rows = await raw(sql, `SELECT COUNT(*)::int AS n FROM scans s WHERE ${gv.storedScoreReadableSql('s')}`);
    assert.equal(rows[0].n, FIXTURES.filter((f) => f.readable).length);
  });

  it('control: the AVG FILTER the public route uses leaves out the withheld rows', async () => {
    const readable = FIXTURES.filter((f) => f.readable && f.row.status === 'completed' && f.row.score !== null);
    const mean = readable.reduce((a, f) => a + f.row.score, 0) / readable.length;
    const [row] = await raw(sql, `SELECT (AVG(score) FILTER (WHERE ${gv.storedScoreReadableSql()}))::numeric(6,2) AS avg_readable, AVG(score)::numeric(6,2) AS avg_all FROM scans WHERE status = 'completed'`);
    assert.equal(Number(row.avg_readable), Number(mean.toFixed(2)));
    assert.notEqual(Number(row.avg_all), Number(row.avg_readable), 'the fixtures must contain withheld rows that would inflate the plain average');
  });
});
