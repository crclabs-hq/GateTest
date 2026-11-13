// splitStatements must not cut a script at a `;` that is not a statement end.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { splitStatements, runStatements } = require('../website/app/lib/sql-statements');

describe('splitStatements', () => {
  it('control: plain statements split, blanks dropped', () => {
    assert.deepEqual(splitStatements('CREATE TABLE a (x int);\n  CREATE INDEX i ON a (x);\n'), ['CREATE TABLE a (x int)', 'CREATE INDEX i ON a (x)']);
  });
  it('keeps a quoted semicolon, with the doubled-quote escape', () => {
    assert.deepEqual(splitStatements(`INSERT INTO t VALUES ('a;b', 'it''s; ok'); SELECT 1;`), [`INSERT INTO t VALUES ('a;b', 'it''s; ok')`, 'SELECT 1']);
    assert.deepEqual(splitStatements(`SELECT "we;ird" FROM t;`), [`SELECT "we;ird" FROM t`]);
  });
  it('keeps a dollar-quoted body whole (anonymous and tagged)', () => {
    const fn = `CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql`;
    assert.deepEqual(splitStatements(`${fn}; SELECT 2;`), [fn, 'SELECT 2']);
    const tagged = `DO $body$ BEGIN PERFORM 1; END $body$`;
    assert.deepEqual(splitStatements(`${tagged};`), [tagged]);
  });
  it('drops line and block comments, including a semicolon inside one', () => {
    assert.deepEqual(splitStatements('SELECT 1; -- done; really\nSELECT 2 /* a; /* nested; */ b */;'), ['SELECT 1', 'SELECT 2']);
  });
  it('a comment marker inside a string is data, not a comment', () => {
    assert.deepEqual(splitStatements(`SELECT '--x;', '/*y*/';`), [`SELECT '--x;', '/*y*/'`]);
  });
  it('refuses an unterminated quote, dollar-quote or block comment', () => {
    assert.throws(() => splitStatements(`SELECT 'abc;`), /unterminated '/);
    assert.throws(() => splitStatements(`SELECT $$ abc;`), /unterminated \$\$/);
    assert.throws(() => splitStatements('SELECT 1 /* abc;'), /unterminated block/);
  });
  it('runStatements sends them one by one, in order, through sql.query', async () => {
    const seen = [];
    await runStatements({ query: async (t) => { seen.push(t); } }, 'A; B;');
    assert.deepEqual(seen, ['A', 'B']);
  });
});
