'use strict';

// The one extractor for SQL in application code (src/core/sql-in-code.js).
// A callee whose NAME says sql / query / exec is necessary, not sufficient:
// querySelector, execFile, RegExp.exec, useQuery and execa are not databases,
// and a string that does not start with a SQL verb is not SQL. Each denied
// callee has a QUIET control (called with a SQL-looking string where that is
// plausible) beside a FIRES control.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { sqlInStatement, isSqlShaped } = require('../src/core/sql-in-code');

// The module hands the extractor the MASKED statement (literal bodies blanked) and the RAW one.
const mask = (raw) => raw.replace(/(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g, (m, q, body) => q + ' '.repeat(body.length) + q);
const extract = (raw) => sqlInStatement(mask(raw), raw).map((x) => x.sql);

describe('sql-in-code: callee and string must both look like SQL', () => {
  it('FIRES: this.runSql(CREATE ROLE ...), client.query, a tagged template, a method named execute', () => {
    assert.deepStrictEqual(extract("await this.runSql('CREATE ROLE app LOGIN')"), ['CREATE ROLE app LOGIN']);
    assert.deepStrictEqual(extract('await client.query(`DROP DATABASE IF EXISTS ${db}`)'), ['DROP DATABASE IF EXISTS ${db}']);
    assert.deepStrictEqual(extract('await sql`CREATE ROLE ${sql(role)} LOGIN`'), ['CREATE ROLE ${sql(role)} LOGIN']);
    assert.deepStrictEqual(extract("await pool.execute('GRANT CONNECT ON DATABASE d TO r')"), ['GRANT CONNECT ON DATABASE d TO r']);
  });

  const DENIED = [
    ['document.querySelector', "document.querySelector('CREATE ROLE x')"],
    ['execFile', "await execFile('psql', ['-c', 'CREATE ROLE x'])"],
    ['RegExp.exec', "const m = RegExp.exec('CREATE ROLE x')"],
    ['pattern.exec (receiver named like a regex)', "const m = createRolePattern.exec('CREATE ROLE x')"],
    ['useQuery', "const r = useQuery('SELECT * FROM users')"],
    ['execa', "await execa('psql', ['-c', 'DROP DATABASE x'])"],
  ];
  for (const [name, stmt] of DENIED) {
    it(`QUIET: ${name}, even with a SQL-looking string`, () => {
      assert.deepStrictEqual(extract(stmt), []);
    });
  }

  it('QUIET: a SQL-named call whose string is not SQL ("hello CREATE", a path, a log line)', () => {
    assert.deepStrictEqual(extract("await this.runSql('hello CREATE ROLE')"), []);
    assert.deepStrictEqual(extract("client.query('/tmp/dump.sql')"), []);
    assert.deepStrictEqual(extract("execSync('psql -c \"CREATE ROLE x\"')"), []);
  });

  it('isSqlShaped: whitespace and comments may precede the verb; the verb list is closed', () => {
    for (const ok of ['CREATE ROLE x', '  \n alter table t add c int', '/* why */ DROP TABLE t', '-- note\nSELECT 1', 'begin', 'RESET ROLE', 'COMMENT ON ROLE r IS \'x\'', 'delete from t', 'update t set a=1', 'insert into t values (1)', 'set role x', 'grant a to b', 'revoke a from b']) {
      assert.strictEqual(isSqlShaped(ok), true, ok);
    }
    for (const no of ['hello CREATE ROLE', 'psql -c "CREATE ROLE x"', '/tmp/a.sql', 'created', 'SETTINGS', '']) {
      assert.strictEqual(isSqlShaped(no), false, JSON.stringify(no));
    }
  });
});
