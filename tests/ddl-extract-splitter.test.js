'use strict';

/**
 * tests/helpers/ddl-extract.js splitSql: an unterminated single quote used to swallow the rest of
 * the input into one statement, so every DDL statement after it vanished silently (Doctrine 1).
 * It now throws, naming where the quote opened. Control pair: well-formed input still splits.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { splitSql } = require('./helpers/ddl-extract');

describe('splitSql refuses an unterminated quote instead of swallowing the rest', () => {
  it('an unterminated single quote throws, naming line and column', () => {
    const sql = "CREATE TABLE IF NOT EXISTS a (x text DEFAULT 'oops);\nCREATE TABLE IF NOT EXISTS b (y int);";
    const at = sql.indexOf("'");
    assert.throws(() => splitSql(sql), new RegExp(`unterminated single quote opened at line 1, column ${at + 1} \\(offset ${at}\\)`));
  });

  it('the position follows the quote across lines', () => {
    const sql = 'CREATE TABLE IF NOT EXISTS a (x int);\n\nCREATE TABLE IF NOT EXISTS b (y text DEFAULT \'bad);';
    const col = sql.split('\n')[2].indexOf("'") + 1;
    assert.throws(() => splitSql(sql), new RegExp(`opened at line 3, column ${col} `));
  });

  it('dollar-quoting is not supported by the splitter: $$ is plain text, and a quote inside it is still unterminated', () => {
    const sql = "CREATE TABLE IF NOT EXISTS a (x text DEFAULT $$it's$$);\nCREATE TABLE IF NOT EXISTS b (y int);";
    assert.throws(() => splitSql(sql), /unterminated single quote/);
  });

  it('CONTROL: terminated quotes (with a semicolon and a parenthesis inside) split exactly as before', () => {
    const sql = "CREATE TABLE IF NOT EXISTS a (x text DEFAULT 'a;b)');\nCREATE TABLE IF NOT EXISTS b (y int); -- trailing 'comment\n";
    assert.deepStrictEqual(splitSql(sql), [
      "CREATE TABLE IF NOT EXISTS a (x text DEFAULT 'a;b)')",
      'CREATE TABLE IF NOT EXISTS b (y int)',
    ]);
  });

  it('CONTROL: an escaped (doubled) quote is two quotes and stays terminated', () => {
    assert.deepStrictEqual(splitSql("CREATE TABLE IF NOT EXISTS a (x text DEFAULT 'it''s');"), ["CREATE TABLE IF NOT EXISTS a (x text DEFAULT 'it''s')"]);
  });
});
