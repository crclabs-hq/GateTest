'use strict';
// GT-F.263: go:sql-sprintf measured 18 false positives on go-gitea models/db/*:
// `fmt.Sprintf("UPDATE %s SET max_index=? WHERE group_id=?", tableName)` binds
// every value with `?` and interpolates only a table NAME. A name in an
// identifier position with the values bound reports as a warning
// (go:sql-sprintf-identifier); a verb in a VALUE position stays the error.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runLanguageChecks } = require('../src/core/universal-checker');

let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-gosql-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

/** { rule: severity } of the failing sql-sprintf* findings for one Go source. */
function sev(body) {
  fs.writeFileSync(path.join(tmp, 'a.go'), `package c\nfunc f() {\n${body}\n}\n`);
  const out = {};
  runLanguageChecks('go', tmp, { addCheck(name, passed, d = {}) { if (passed === false && /^go:sql-sprintf/.test(name)) out[name.split(':')[1]] = d.severity || 'error'; } });
  return out;
}

describe('go:sql-sprintf — a bound query naming its table is a warning, a value is still an error (GT-F.263)', () => {
  const identifierOnly = {
    'UPDATE %s (go-gitea index.go:29)': '\tres, err := e.Exec(fmt.Sprintf("UPDATE %s SET max_index=? WHERE group_id=? AND max_index<?", tableName), maxIndex, groupID, maxIndex)',
    'INSERT INTO %s (index.go:39)': '\t_, errIns := e.Exec(fmt.Sprintf("INSERT INTO %s (group_id, max_index) VALUES (?, ?)", tableName), groupID, maxIndex)',
    'SELECT ... FROM %s (index.go:41)': '\thas, err := e.SQL(fmt.Sprintf("SELECT max_index FROM %s WHERE group_id=?", tableName), groupID).Get(&idx)',
    'DELETE FROM %s (index.go:170)': '\t_, err := Exec(ctx, fmt.Sprintf("DELETE FROM %s WHERE group_id=?", tableName), groupID)',
    'a quoted identifier': '\te.Exec(fmt.Sprintf("DELETE FROM `%s` WHERE id=?", tableName), id)',
    'a two-line query with a %s.column qualifier (index.go:57)': '\tres, err := q.Query(fmt.Sprintf("INSERT INTO %s (group_id, max_index) "+\n\t\t"VALUES (?,1) ON CONFLICT (group_id) DO UPDATE SET max_index = %s.max_index+1 RETURNING max_index",\n\t\ttableName, tableName), groupID)',
    'a $n-bound Postgres query': '\tdb.Query(fmt.Sprintf("SELECT id FROM %s WHERE name = $1", tbl), name)',
  };
  for (const [label, body] of Object.entries(identifierOnly)) {
    it(`QUIET as an error: ${label} -> warning only`, () => {
      assert.deepStrictEqual(sev(body), { 'sql-sprintf-identifier': 'warning' });
    });
  }

  const valuePosition = {
    'a quoted value after =': '\tq := fmt.Sprintf("SELECT id FROM users WHERE name = \'%s\'", n)',
    'IN (%s)': '\tq := fmt.Sprintf("SELECT id FROM users WHERE id IN (%s) AND ok=?", ids)',
    'LIKE': '\tq := fmt.Sprintf("SELECT id FROM users WHERE name LIKE \'%%%s%%\' AND ok=?", n)',
    'VALUES (%s)': '\tq := fmt.Sprintf("INSERT INTO t (a) VALUES (%s)", v)',
    'a table name AND a value, both interpolated': '\tq := fmt.Sprintf("SELECT id FROM %s WHERE name = \'%s\'", tbl, n)',
    'a table name with NOTHING bound': '\tq := fmt.Sprintf("SELECT id FROM %s", tbl)',
  };
  for (const [label, body] of Object.entries(valuePosition)) {
    it(`FIRE: ${label} stays an error`, () => {
      assert.deepStrictEqual(sev(body), { 'sql-sprintf': 'error' });
    });
  }
});
