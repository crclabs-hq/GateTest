'use strict';
/**
 * GT-S.14 / GT-F.315 — control-pair tests for python:sql-concat Django ORM
 * backend false positives:
 *   1. django/db/backends/base/creation.py:215 — CREATE DATABASE DDL with
 *      quote_name(...) / sql.Identifier(...) + verified suffix helper.
 *   2. django/db/backends/oracle/operations.py:354 — Oracle sequence
 *      '"%s".currval' % sq_name derived from _get_sequence_name(...).
 *   3. django/db/backends/sqlite3/base.py:331 — SQLite BEGIN {self.transaction_mode}.
 * Every firing control MUST still emit blocking python:sql-concat.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const PythonModule = require('../src/modules/python');

async function sqlConcatErrors(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s14-py-sql-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body);
    }
    const checks = [];
    const result = { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
    await new PythonModule().run(result, { projectRoot: root });
    return checks
      .filter((c) => !c.passed && c.severity === 'error' && String(c.name || '').startsWith('python:sql-concat:'))
      .map((c) => `${c.file}:${c.line}`)
      .sort();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('GT-S.14 python:sql-concat — ORM DDL, sequence currval, and BEGIN transaction mode', () => {
  it('QUIET: Django CREATE DATABASE DDL with quote_name/sql.Identifier and verified suffix helper', async () => {
    const basePy = [
      'class BaseDatabaseCreation:',
      '    def _execute_create_test_db(self, cursor, parameters, keepdb=False):',
      '        cursor.execute("CREATE DATABASE %(dbname)s %(suffix)s" % parameters)',
      '    def _create_test_db(self, name, keepdb=False):',
      '        test_db_params = {',
      '            "dbname": self.connection.ops.quote_name(name),',
      '            "suffix": self.sql_table_creation_suffix(),',
      '        }',
      '        with self._nodb_cursor() as cursor:',
      '            self._execute_create_test_db(cursor, test_db_params, keepdb)',
      '    def sql_table_creation_suffix(self):',
      '        return ""',
      '    def create_inline(self, cursor, name):',
      '        cursor.execute(f"CREATE DATABASE {self.connection.ops.quote_name(name)}")',
      '        cursor.execute(f"ALTER DATABASE {sql.Identifier(name)}")',
      '        cursor.execute("DROP DATABASE %(dbname)s" % {"dbname": self.connection.ops.quote_name(name)})',
      '',
    ].join('\n');
    const pgPy = [
      'from db.base import BaseDatabaseCreation',
      'class DatabaseCreation(BaseDatabaseCreation):',
      '    def _quote_name(self, name):',
      '        return self.connection.ops.quote_name(name)',
      '    def _get_database_create_suffix(self, template=None):',
      '        return "WITH TEMPLATE {}".format(self._quote_name(template)) if template else ""',
      '    def _execute_create_test_db(self, cursor, parameters, keepdb=False):',
      '        super()._execute_create_test_db(cursor, parameters, keepdb)',
      '    def _clone_test_db(self, target, source):',
      '        params = {"dbname": self._quote_name(target), "suffix": self._get_database_create_suffix(template=source)}',
      '        with self._nodb_cursor() as cursor:',
      '            self._execute_create_test_db(cursor, params, False)',
      '',
    ].join('\n');
    assert.deepEqual(await sqlConcatErrors({ 'db/base.py': basePy, 'db/pg.py': pgPy }), []);
  });

  it('QUIET: Django Oracle last_insert_id sequence .currval/.nextval from _get_sequence_name', async () => {
    const oraclePy = [
      'class DatabaseOperations:',
      '    def _get_sequence_name(self, cursor, table, pk_name):',
      '        cursor.execute("SELECT sequence_name FROM user_tab_identity_cols WHERE table_name = UPPER(%s)", [table])',
      '        return cursor.fetchone()[0]',
      '    def last_insert_id(self, cursor, table_name, pk_name):',
      '        sq_name = self._get_sequence_name(cursor, strip_quotes(table_name), pk_name)',
      '        cursor.execute(\'"%s".currval\' % sq_name)',
      '        cursor.execute(f\'SELECT "{sq_name}".nextval FROM DUAL\')',
      '        return cursor.fetchone()[0]',
      '',
    ].join('\n');
    assert.deepEqual(await sqlConcatErrors({ 'db/oracle.py': oraclePy }), []);
  });

  it('QUIET: Django SQLite BEGIN {self.transaction_mode} and allowlist-checked local mode', async () => {
    const sqlitePy = [
      'class DatabaseWrapper:',
      '    transaction_modes = frozenset(["DEFERRED", "EXCLUSIVE", "IMMEDIATE"])',
      '    def get_connection_params(self, kwargs):',
      '        transaction_mode = kwargs.pop("transaction_mode", None)',
      '        if transaction_mode is not None and transaction_mode.upper() not in self.transaction_modes:',
      '            raise ValueError("bad mode")',
      '        self.transaction_mode = transaction_mode.upper() if transaction_mode else None',
      '    def _start_transaction_under_autocommit(self):',
      '        if self.transaction_mode is None:',
      '            self.cursor().execute("BEGIN")',
      '        else:',
      '            self.cursor().execute(f"BEGIN {self.transaction_mode}")',
      '    def begin_checked(self, cursor, mode):',
      '        if mode.upper() not in ("DEFERRED", "IMMEDIATE", "EXCLUSIVE"):',
      '            raise ValueError("invalid")',
      '        cursor.execute(f"BEGIN {mode} TRANSACTION")',
      '',
    ].join('\n');
    assert.deepEqual(await sqlConcatErrors({ 'db/sqlite.py': sqlitePy }), []);
  });

  it('FIRING CONTROLS: real SQLi, unquoted DDL, tainted BEGIN, and non-sequence/tainted currval MUST STILL FIRE', async () => {
    const badPy = [
      'def sqli_controls(self, cursor, request, user_input, sq_name, mode, seq):',
      '    cursor.execute(f"SELECT * FROM users WHERE name = \'{user_input}\'")',                                 // 2
      '    cursor.execute("DELETE FROM orders WHERE id = %s" % request.args["id"])',                               // 3
      '    cursor.execute(f"CREATE DATABASE {request.args[\'db\']}")',                                             // 4
      '    cursor.execute(f"BEGIN {request.GET[\'mode\']}")',                                                      // 5
      '    cursor.execute(\'SELECT "%s".currval FROM users WHERE id = %s\' % (sq_name, request.args["id"]))',      // 6
      '    cursor.execute(f"BEGIN {mode}")',                                                                       // 7 unvalidated param
      '    cursor.execute(f"BEGIN {self.transaction_mode}; DROP TABLE users")',                                    // 8 multi-statement
      '    cursor.execute(\'"%s".currval\' % request.args["seq"])',                                                // 9 tainted seq
      '    cursor.execute(\'"%s".currval\' % seq)',                                                                // 10 bare param seq
      '',
    ].join('\n');
    assert.deepEqual(await sqlConcatErrors({ 'app/views.py': badPy }), [
      'app/views.py:10',
      'app/views.py:2',
      'app/views.py:3',
      'app/views.py:4',
      'app/views.py:5',
      'app/views.py:6',
      'app/views.py:7',
      'app/views.py:8',
      'app/views.py:9',
    ]);
  });

  it('FIRING CONTROLS: bypass probes (tainted self.transaction_mode, tainted _get_sequence_name arg, suffix-only DDL, public DDL helper)', async () => {
    const bypassPy = [
      'class BypassProbes:',
      '    def set_mode_tainted(self, request):',
      '        m = request.GET["mode"]',
      '        self.transaction_mode = m',
      '    def run_tainted_begin(self):',
      '        self.cursor().execute(f"BEGIN {self.transaction_mode}")',                                           // 6
      '    def tainted_seq(self, cursor, request, pk):',
      '        sq_name = self._get_sequence_name(cursor, request.GET["table"], pk)',
      '        cursor.execute(\'"%s".currval\' % sq_name)',                                                         // 9
      '    def seq_in_select(self, cursor, table, pk):',
      '        sq_name = self._get_sequence_name(cursor, table, pk)',
      '        cursor.execute(\'SELECT * FROM "%s"\' % sq_name)',                                                   // 12
      '    def sql_table_creation_suffix(self):',
      '        return ""',
      '    def suffix_only_ddl(self, cursor):',
      '        cursor.execute("CREATE DATABASE %(suffix)s" % {"suffix": self.sql_table_creation_suffix()})',        // 16
      '    def execute_create_test_db(self, cursor, parameters):',
      '        cursor.execute("CREATE DATABASE %(dbname)s" % parameters)',                                          // 18 public method
      '',
    ].join('\n');
    assert.deepEqual(await sqlConcatErrors({ 'app/bypass.py': bypassPy }), [
      'app/bypass.py:12',
      'app/bypass.py:16',
      'app/bypass.py:18',
      'app/bypass.py:6',
      'app/bypass.py:9',
    ]);
  });

  it('FIRING CONTROL: tainted DDL suffix helper definition breaks DDL proof', async () => {
    const taintedSuffixPy = [
      'class BadCreation:',
      '    def sql_table_creation_suffix(self):',
      '        return request.GET["suffix"]',
      '    def create(self, cursor, name):',
      '        params = {"dbname": self.connection.ops.quote_name(name), "suffix": self.sql_table_creation_suffix()}',
      '        cursor.execute("CREATE DATABASE %(dbname)s %(suffix)s" % params)',                                  // 6
      '',
    ].join('\n');
    assert.deepEqual(await sqlConcatErrors({ 'app/bad_ddl.py': taintedSuffixPy }), ['app/bad_ddl.py:6']);
  });
});
