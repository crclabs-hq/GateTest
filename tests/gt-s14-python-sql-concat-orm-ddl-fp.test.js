'use strict';
/**
 * GT-S.14 / GT-F.315 — control-pair + adversarial bypass regression tests for
 * python:sql-concat Django ORM DDL, Oracle sequence currval, and SQLite BEGIN mode.
 * Every firing control and every bypass probe MUST emit blocking python:sql-concat.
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
    await new PythonModule().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.severity === 'error' && String(c.name || '').startsWith('python:sql-concat:')).map((c) => `${c.file}:${c.line}`).sort();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('GT-S.14 python:sql-concat — ORM DDL, sequence currval, and BEGIN transaction mode', () => {
  it('QUIET: Django CREATE DATABASE DDL (base/pg/mysql), Oracle sequence currval, and SQLite BEGIN mode', async () => {
    const basePy = 'class BaseDatabaseCreation:\n    def _execute_create_test_db(self, cursor, parameters, keepdb=False):\n        cursor.execute("CREATE DATABASE %(dbname)s %(suffix)s" % parameters)\n    def _create_test_db(self, name, keepdb=False):\n        test_db_params = {"dbname": self.connection.ops.quote_name(name), "suffix": self.sql_table_creation_suffix()}\n        with self._nodb_cursor() as cursor:\n            self._execute_create_test_db(cursor, test_db_params, keepdb)\n    def sql_table_creation_suffix(self):\n        return ""\n    def create_inline(self, cursor, name):\n        cursor.execute(f"CREATE DATABASE {self.connection.ops.quote_name(name)}")\n        cursor.execute(f"ALTER DATABASE {sql.Identifier(name)}")\n        cursor.execute("DROP DATABASE %(dbname)s" % {"dbname": self.connection.ops.quote_name(name)})\n';
    const pgPy = 'from db.base import BaseDatabaseCreation\nclass DatabaseCreation(BaseDatabaseCreation):\n    def _quote_name(self, name):\n        return self.connection.ops.quote_name(name)\n    def _get_database_create_suffix(self, encoding=None, template=None):\n        suffix = ""\n        if encoding:\n            suffix += " ENCODING \'{}\'".format(encoding)\n        if template:\n            suffix += " TEMPLATE {}".format(self._quote_name(template))\n        return suffix and "WITH" + suffix\n    def sql_table_creation_suffix(self):\n        test_settings = self.connection.settings_dict["TEST"]\n        return self._get_database_create_suffix(encoding=test_settings["CHARSET"], template=test_settings.get("TEMPLATE"))\n    def _execute_create_test_db(self, cursor, parameters, keepdb=False):\n        super()._execute_create_test_db(cursor, parameters, keepdb)\n    def _clone_test_db(self, target, source):\n        params = {"dbname": self._quote_name(target), "suffix": self._get_database_create_suffix(template=source)}\n        with self._nodb_cursor() as cursor:\n            self._execute_create_test_db(cursor, params, False)\n';
    const mysqlPy = 'from db.base import BaseDatabaseCreation\nclass MysqlCreation(BaseDatabaseCreation):\n    def sql_table_creation_suffix(self):\n        suffix = []\n        test_settings = self.connection.settings_dict["TEST"]\n        if test_settings["CHARSET"]:\n            suffix.append("CHARACTER SET %s" % test_settings["CHARSET"])\n        return " ".join(suffix)\n';
    const oraclePy = 'class DatabaseOperations:\n    def _get_no_autofield_sequence_name(self, table):\n        return "%s_SQ" % truncate_name(strip_quotes(table), 27).upper()\n    def _get_sequence_name(self, cursor, table, pk_name):\n        cursor.execute("SELECT sequence_name FROM user_tab_identity_cols WHERE table_name = UPPER(%s)", [table])\n        row = cursor.fetchone()\n        return self._get_no_autofield_sequence_name(table) if row is None else row[0]\n    def last_insert_id(self, cursor, table_name, pk_name):\n        sq_name = self._get_sequence_name(cursor, strip_quotes(table_name), pk_name)\n        cursor.execute(\'"%s".currval\' % sq_name)\n        cursor.execute(f\'SELECT "{sq_name}".nextval FROM DUAL\')\n        return cursor.fetchone()[0]\n';
    const sqlitePy = 'class DatabaseWrapper:\n    transaction_modes = frozenset(["DEFERRED", "EXCLUSIVE", "IMMEDIATE"])\n    def get_connection_params(self, kwargs):\n        transaction_mode = kwargs.pop("transaction_mode", None)\n        if (\n            transaction_mode is not None\n            and transaction_mode.upper() not in self.transaction_modes\n        ):\n            raise ValueError("bad mode")\n        self.transaction_mode = transaction_mode.upper() if transaction_mode else None\n    def _start_transaction_under_autocommit(self):\n        if self.transaction_mode is None:\n            self.cursor().execute("BEGIN")\n        else:\n            self.cursor().execute(f"BEGIN {self.transaction_mode}")\n    def begin_checked(self, cursor, mode):\n        if mode.upper() not in ("DEFERRED", "IMMEDIATE", "EXCLUSIVE"):\n            raise ValueError("invalid")\n        cursor.execute(f"BEGIN {mode} TRANSACTION")\n    def begin_positive_branch(self, cursor, mode):\n        if mode in ("DEFERRED", "IMMEDIATE"):\n            cursor.execute(f"BEGIN {mode}")\n';
    assert.deepEqual(await sqlConcatErrors({ 'db/base.py': basePy, 'db/pg.py': pgPy, 'db/mysql.py': mysqlPy, 'db/oracle.py': oraclePy, 'db/sqlite.py': sqlitePy }), []);
  });

  it('FIRING CONTROLS: real SQLi, unquoted DDL, tainted/unvalidated BEGIN, and non-sequence/tainted currval', async () => {
    const badPy = [
      'def sqli_controls(self, cursor, request, user_input, sq_name, mode, seq):',
      '    cursor.execute(f"SELECT * FROM users WHERE name = \'{user_input}\'")',
      '    cursor.execute("DELETE FROM orders WHERE id = %s" % request.args["id"])',
      '    cursor.execute(f"CREATE DATABASE {request.args[\'db\']}")',
      '    cursor.execute(f"BEGIN {request.GET[\'mode\']}")',
      '    cursor.execute(\'SELECT "%s".currval FROM users WHERE id = %s\' % (sq_name, request.args["id"]))',
      '    cursor.execute(f"BEGIN {mode}")',
      '    cursor.execute(f"BEGIN {self.transaction_mode}; DROP TABLE users")',
      '    cursor.execute(\'"%s".currval\' % request.args["seq"])',
      '    cursor.execute(\'"%s".currval\' % seq)',
    ].join('\n') + '\n';
    assert.deepEqual(await sqlConcatErrors({ 'app/views.py': badPy }), [
      'app/views.py:10', 'app/views.py:2', 'app/views.py:3', 'app/views.py:4', 'app/views.py:5',
      'app/views.py:6', 'app/views.py:7', 'app/views.py:8', 'app/views.py:9',
    ]);
  });

  it('ADVERSARIAL BYPASS REGRESSIONS (BEGIN): unvalidated ctor, external write, 2-hop taint, commented/inverted/mixed/rebound guards', async () => {
    const cases = [
      ['ctor_param', { 'a.py': 'class C:\n    def __init__(self, mode):\n        self.transaction_mode = mode\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n' }, ['a.py:5']],
      ['external_write_no_assign', { 'a.py': 'class C:\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\ndef v(db, request):\n    db.transaction_mode = request.GET["mode"]\n' }, ['a.py:3']],
      ['external_write_with_lit_assign', { 'a.py': 'class C:\n    def __init__(self):\n        self.transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\ndef v(db, request):\n    db.transaction_mode = request.GET["mode"]\n' }, ['a.py:5']],
      ['two_hop_taint', { 'a.py': 'class C:\n    def s(self, request):\n        a = request.GET["mode"]\n        b = a\n        self.transaction_mode = b\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n' }, ['a.py:7']],
      ['commented_guard', { 'a.py': 'def f(cursor, mode):\n    # if mode not in ("DEFERRED",):\n    #     raise ValueError()\n    cursor.execute(f"BEGIN {mode}")\n' }, ['a.py:4']],
      ['inverted_branch', { 'a.py': 'def f(cursor, mode):\n    if mode not in ("DEFERRED",):\n        cursor.execute(f"BEGIN {mode}")\n' }, ['a.py:3']],
      ['positive_else_branch', { 'a.py': 'def f(cursor, mode):\n    if mode in ("DEFERRED",):\n        pass\n    else:\n        cursor.execute(f"BEGIN {mode}")\n' }, ['a.py:5']],
      ['mixed_allowlist', { 'a.py': 'def f(cursor, mode, extra):\n    if mode not in ("DEFERRED", extra):\n        raise ValueError()\n    cursor.execute(f"BEGIN {mode}")\n' }, ['a.py:4']],
      ['rebound_after_guard', { 'a.py': 'def f(cursor, mode, request):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    mode = request.GET["mode"]\n    cursor.execute(f"BEGIN {mode}")\n' }, ['a.py:5']],
    ];
    for (const [label, files, want] of cases) assert.deepEqual(await sqlConcatErrors(files), want, label);
  });

  it('ADVERSARIAL BYPASS REGRESSIONS (sequence/DDL/dictParam): imported/decorated/masked/unquoted helpers, unrelated class, standalone mutation', async () => {
    const cases = [
      ['imported_seq', { 'a.py': 'from ext import get_sequence_name\ndef f(cursor, table):\n    sq = get_sequence_name(cursor, table)\n    cursor.execute(\'"%s".currval\' % sq)\n' }, ['a.py:4']],
      ['undefined_self_seq', { 'a.py': 'class O:\n    def f(self, cursor, table):\n        sq = self._get_sequence_name(cursor, table)\n        cursor.execute(\'"%s".currval\' % sq)\n' }, ['a.py:4']],
      ['decorated_seq', { 'a.py': 'class O:\n    @deco\n    def _get_sequence_name(self, cursor, table):\n        cursor.execute("SELECT sequence_name FROM t WHERE n = %s", [table])\n        return cursor.fetchone()[0]\n    def f(self, cursor, table):\n        sq = self._get_sequence_name(cursor, table)\n        cursor.execute(\'"%s".currval\' % sq)\n' }, ['a.py:8']],
      ['masked_fstring_seq', { 'a.py': 'class O:\n    def _get_sequence_name(self, cursor, request):\n        return f"{request.GET[\'seq\']}"\n    def f(self, cursor, request):\n        sq = self._get_sequence_name(cursor, request)\n        cursor.execute(\'"%s".currval\' % sq)\n' }, ['a.py:6']],
      ['unquoted_param_seq', { 'a.py': 'class O:\n    def _get_sequence_name(self, table):\n        return f"seq_{table}"\n    def f(self, cursor, table):\n        sq = self._get_sequence_name(table)\n        cursor.execute(\'"%s".currval\' % sq)\n' }, ['a.py:6']],
      ['tainted_arg_seq', { 'a.py': 'class O:\n    def _get_sequence_name(self, cursor, table, pk):\n        cursor.execute("SELECT sequence_name FROM t WHERE n = %s", [table])\n        return cursor.fetchone()[0]\n    def f(self, cursor, request, pk):\n        sq = self._get_sequence_name(cursor, request.GET["t"], pk)\n        cursor.execute(\'"%s".currval\' % sq)\n' }, ['a.py:7']],
      ['masked_fstring_suffix', { 'a.py': 'class C:\n    def sql_table_creation_suffix(self):\n        return f"WITH {request.GET[\'suffix\']}"\n    def create(self, cursor, name):\n        p = {"dbname": self.connection.ops.quote_name(name), "suffix": self.sql_table_creation_suffix()}\n        cursor.execute("CREATE DATABASE %(dbname)s %(suffix)s" % p)\n' }, ['a.py:6']],
      ['unquoted_param_suffix', { 'a.py': 'class C:\n    def _get_database_create_suffix(self, template):\n        return f"WITH TEMPLATE {template}"\n    def create(self, cursor, name, tpl):\n        p = {"dbname": self.connection.ops.quote_name(name), "suffix": self._get_database_create_suffix(tpl)}\n        cursor.execute("CREATE DATABASE %(dbname)s %(suffix)s" % p)\n' }, ['a.py:6']],
      ['unrelated_class_suffix', { 'good.py': 'class Good:\n    def sql_table_creation_suffix(self):\n        return ""\n', 'evil.py': 'from ext import ExternalBase\nclass EvilCreation(ExternalBase):\n    def create(self, cursor, name):\n        p = {"dbname": self.connection.ops.quote_name(name), "suffix": self.sql_table_creation_suffix()}\n        cursor.execute("CREATE DATABASE %(dbname)s %(suffix)s" % p)\n' }, ['evil.py:5']],
      ['suffix_only_and_public_ddl', { 'a.py': 'class C:\n    def sql_table_creation_suffix(self):\n        return ""\n    def f(self, cursor, parameters):\n        cursor.execute("CREATE DATABASE %(suffix)s" % {"suffix": self.sql_table_creation_suffix()})\n        cursor.execute("CREATE DATABASE %(dbname)s" % parameters)\n' }, ['a.py:5', 'a.py:6']],
      ['standalone_dict_mutated', { 'a.py': 'def _run_ddl(cursor, params):\n    params.update({"dbname": request.GET["db"]})\n    cursor.execute("CREATE DATABASE %(dbname)s" % params)\ndef v(cursor, name):\n    _run_ddl(cursor, {"dbname": connection.ops.quote_name(name)})\n' }, ['a.py:3']],
    ];
    for (const [label, files, want] of cases) assert.deepEqual(await sqlConcatErrors(files), want, label);
  });
});
