'use strict';
/**
 * GT-S.14 / GT-F.315 — control-pair + Round-1/2/3/4 adversarial bypass regression tests for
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
    for (const [rel, body] of Object.entries(files)) { const abs = path.join(root, rel); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, body); }
    const checks = [];
    await new PythonModule().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.severity === 'error' && String(c.name || '').startsWith('python:sql-concat:')).map((c) => `${c.file}:${c.line}`).sort();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const ddl = (body, call = 'self.sql_table_creation_suffix()') => `class C:\n${body}    def create(self, cursor, name):\n        p = {"dbname": self.connection.ops.quote_name(name), "suffix": ${call}}\n        cursor.execute("CREATE DATABASE %(dbname)s %(suffix)s" % p)\n`;
const runAll = async (cases) => { for (const [label, files, want] of cases) assert.deepEqual(await sqlConcatErrors(files), want, label); };

describe('GT-S.14 python:sql-concat — ORM DDL, sequence currval, and BEGIN transaction mode', () => {
  it('QUIET: Django CREATE DATABASE DDL (base/pg/mysql), Oracle sequence currval, and SQLite BEGIN mode', async () => {
    const basePy = 'class BaseDatabaseCreation:\n    def _execute_create_test_db(self, cursor, parameters, keepdb=False):\n        cursor.execute("CREATE DATABASE %(dbname)s %(suffix)s" % parameters)\n    def _create_test_db(self, name, keepdb=False):\n        test_db_params = {"dbname": self.connection.ops.quote_name(name), "suffix": self.sql_table_creation_suffix()}\n        with self._nodb_cursor() as cursor:\n            self._execute_create_test_db(cursor, test_db_params, keepdb)\n    def sql_table_creation_suffix(self):\n        return ""\n    def create_inline(self, cursor, name):\n        cursor.execute(f"CREATE DATABASE {self.connection.ops.quote_name(name)}")\n        cursor.execute(f"ALTER DATABASE {sql.Identifier(name)}")\n        cursor.execute("DROP DATABASE %(dbname)s" % {"dbname": self.connection.ops.quote_name(name)})\n';
    const pgPy = 'from db.base import BaseDatabaseCreation\nclass DatabaseCreation(BaseDatabaseCreation):\n    def _quote_name(self, name):\n        return self.connection.ops.quote_name(name)\n    def _get_database_create_suffix(self, encoding=None, template=None):\n        suffix = ""\n        if encoding:\n            suffix += " ENCODING \'{}\'".format(encoding)\n        if template:\n            suffix += " TEMPLATE {}".format(self._quote_name(template))\n        return suffix and "WITH" + suffix\n    def sql_table_creation_suffix(self):\n        test_settings = self.connection.settings_dict["TEST"]\n        return self._get_database_create_suffix(encoding=test_settings["CHARSET"], template=test_settings.get("TEMPLATE"))\n    def _execute_create_test_db(self, cursor, parameters, keepdb=False):\n        super()._execute_create_test_db(cursor, parameters, keepdb)\n    def _clone_test_db(self, target, source):\n        params = {"dbname": self._quote_name(target), "suffix": self._get_database_create_suffix(template=source)}\n        with self._nodb_cursor() as cursor:\n            self._execute_create_test_db(cursor, params, False)\n';
    const mysqlPy = 'from db.base import BaseDatabaseCreation\nclass MysqlCreation(BaseDatabaseCreation):\n    def sql_table_creation_suffix(self):\n        suffix = []\n        test_settings = self.connection.settings_dict["TEST"]\n        if test_settings["CHARSET"]:\n            suffix.append("CHARACTER SET %s" % test_settings["CHARSET"])\n        return " ".join(suffix)\n';
    const oraclePy = 'from django.db.backends.utils import strip_quotes, truncate_name\nclass DatabaseOperations:\n    def _get_no_autofield_sequence_name(self, table):\n        return "%s_SQ" % truncate_name(strip_quotes(table), 27).upper()\n    def _get_sequence_name(self, cursor, table, pk_name):\n        cursor.execute("SELECT sequence_name FROM user_tab_identity_cols WHERE table_name = UPPER(%s)", [table])\n        row = cursor.fetchone()\n        return self._get_no_autofield_sequence_name(table) if row is None else row[0]\n    def last_insert_id(self, cursor, table_name, pk_name):\n        sq_name = self._get_sequence_name(cursor, strip_quotes(table_name), pk_name)\n        cursor.execute(\'"%s".currval\' % sq_name)\n        cursor.execute(f\'SELECT "{sq_name}".nextval FROM DUAL\')\n        return cursor.fetchone()[0]\n';
    const sqlitePy = 'class DatabaseWrapper:\n    transaction_modes = frozenset(["DEFERRED", "EXCLUSIVE", "IMMEDIATE"])\n    def get_connection_params(self, kwargs):\n        transaction_mode = kwargs.pop("transaction_mode", None)\n        if (\n            transaction_mode is not None\n            and transaction_mode.upper() not in self.transaction_modes\n        ):\n            raise ValueError("bad mode")\n        self.transaction_mode = transaction_mode.upper() if transaction_mode else None\n    def _start_transaction_under_autocommit(self):\n        if self.transaction_mode is None:\n            self.cursor().execute("BEGIN")\n        else:\n            self.cursor().execute(f"BEGIN {self.transaction_mode}")\n    def begin_checked(self, cursor, mode):\n        if mode.upper() not in {"DEFERRED", "IMMEDIATE", "EXCLUSIVE"}:\n            raise ValueError("invalid")\n        cursor.execute(f"BEGIN {mode} TRANSACTION")\n    def begin_positive_branch(self, cursor, mode):\n        if mode in ("DEFERRED", "IMMEDIATE"):\n            cursor.execute(f"BEGIN {mode}")\n';
    assert.deepEqual(await sqlConcatErrors({ 'db/base.py': basePy, 'db/pg.py': pgPy, 'db/mysql.py': mysqlPy, 'db/oracle.py': oraclePy, 'db/sqlite.py': sqlitePy }), []);
  });

  it('FIRING CONTROLS: real SQLi, unquoted DDL, tainted/unvalidated BEGIN, and non-sequence/tainted currval', async () => {
    const badPy = 'def sqli_controls(self, cursor, request, user_input, sq_name, mode, seq):\n    cursor.execute(f"SELECT * FROM users WHERE name = \'{user_input}\'")\n    cursor.execute("DELETE FROM orders WHERE id = %s" % request.args["id"])\n    cursor.execute(f"CREATE DATABASE {request.args[\'db\']}")\n    cursor.execute(f"BEGIN {request.GET[\'mode\']}")\n    cursor.execute(\'SELECT "%s".currval FROM users WHERE id = %s\' % (sq_name, request.args["id"]))\n    cursor.execute(f"BEGIN {mode}")\n    cursor.execute(f"BEGIN {self.transaction_mode}; DROP TABLE users")\n    cursor.execute(\'"%s".currval\' % request.args["seq"])\n    cursor.execute(\'"%s".currval\' % seq)\n';
    assert.deepEqual(await sqlConcatErrors({ 'app/views.py': badPy }), ['app/views.py:10', 'app/views.py:2', 'app/views.py:3', 'app/views.py:4', 'app/views.py:5', 'app/views.py:6', 'app/views.py:7', 'app/views.py:8', 'app/views.py:9']);
  });

  it('ADVERSARIAL BYPASS REGRESSIONS (Round 1): BEGIN, sequence, DDL, dictParam', async () => {
    await runAll([
      ['r1_begin', { 'a.py': 'class C:\n    def __init__(self, mode):\n        self.transaction_mode = mode\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n', 'b.py': 'class C:\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\ndef v(db, request):\n    db.transaction_mode = request.GET["mode"]\n', 'c.py': 'class C:\n    def __init__(self):\n        self.transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\ndef v(db, request):\n    db.transaction_mode = request.GET["mode"]\n', 'd.py': 'class C:\n    def s(self, request):\n        a = request.GET["mode"]\n        b = a\n        self.transaction_mode = b\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n' }, ['a.py:5', 'b.py:3', 'c.py:5', 'd.py:7']],
      ['r1_guards', { 'a.py': 'def f(cursor, mode):\n    # if mode not in ("DEFERRED",):\n    #     raise ValueError()\n    cursor.execute(f"BEGIN {mode}")\n', 'b.py': 'def f(cursor, mode):\n    if mode not in ("DEFERRED",):\n        cursor.execute(f"BEGIN {mode}")\n', 'c.py': 'def f(cursor, mode):\n    if mode in ("DEFERRED",):\n        pass\n    else:\n        cursor.execute(f"BEGIN {mode}")\n', 'd.py': 'def f(cursor, mode, extra):\n    if mode not in ("DEFERRED", extra):\n        raise ValueError()\n    cursor.execute(f"BEGIN {mode}")\n', 'e.py': 'def f(cursor, mode, request):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    mode = request.GET["mode"]\n    cursor.execute(f"BEGIN {mode}")\n' }, ['a.py:4', 'b.py:3', 'c.py:5', 'd.py:4', 'e.py:5']],
      ['r1_seq', { 'a.py': 'from ext import get_sequence_name\ndef f(cursor, table):\n    sq = get_sequence_name(cursor, table)\n    cursor.execute(\'"%s".currval\' % sq)\n', 'b.py': 'class O:\n    def f(self, cursor, table):\n        sq = self._get_sequence_name(cursor, table)\n        cursor.execute(\'"%s".currval\' % sq)\n', 'c.py': 'class O:\n    @deco\n    def _get_sequence_name(self, cursor, table):\n        cursor.execute("SELECT sequence_name FROM t WHERE n = %s", [table])\n        return cursor.fetchone()[0]\n    def f(self, cursor, table):\n        sq = self._get_sequence_name(cursor, table)\n        cursor.execute(\'"%s".currval\' % sq)\n', 'd.py': 'class O:\n    def _get_sequence_name(self, cursor, request):\n        return f"{request.GET[\'seq\']}"\n    def f(self, cursor, request):\n        sq = self._get_sequence_name(cursor, request)\n        cursor.execute(\'"%s".currval\' % sq)\n', 'e.py': 'class O:\n    def _get_sequence_name(self, table):\n        return f"seq_{table}"\n    def f(self, cursor, table):\n        sq = self._get_sequence_name(table)\n        cursor.execute(\'"%s".currval\' % sq)\n', 'f.py': 'class O:\n    def _get_sequence_name(self, cursor, table, pk):\n        cursor.execute("SELECT sequence_name FROM t WHERE n = %s", [table])\n        return cursor.fetchone()[0]\n    def f(self, cursor, request, pk):\n        sq = self._get_sequence_name(cursor, request.GET["t"], pk)\n        cursor.execute(\'"%s".currval\' % sq)\n' }, ['a.py:4', 'b.py:4', 'c.py:8', 'd.py:6', 'e.py:6', 'f.py:7']],
      ['r1_ddl', { 'a.py': ddl('    def sql_table_creation_suffix(self):\n        return f"WITH {request.GET[\'suffix\']}"\n'), 'b.py': ddl('    def _get_database_create_suffix(self, template):\n        return f"WITH TEMPLATE {template}"\n', 'self._get_database_create_suffix(tpl)'), 'c.py': 'class C:\n    def sql_table_creation_suffix(self):\n        return ""\n    def f(self, cursor, parameters):\n        cursor.execute("CREATE DATABASE %(suffix)s" % {"suffix": self.sql_table_creation_suffix()})\n        cursor.execute("CREATE DATABASE %(dbname)s" % parameters)\n', 'd.py': 'def _run_ddl(cursor, params):\n    params.update({"dbname": request.GET["db"]})\n    cursor.execute("CREATE DATABASE %(dbname)s" % params)\ndef v(cursor, name):\n    _run_ddl(cursor, {"dbname": connection.ops.quote_name(name)})\n' }, ['a.py:6', 'b.py:6', 'c.py:5', 'c.py:6', 'd.py:3']],
      ['r1_unrelated_cls', { 'good.py': 'class Good:\n    def sql_table_creation_suffix(self):\n        return ""\n', 'evil.py': 'from ext import ExternalBase\nclass EvilCreation(ExternalBase):\n    def create(self, cursor, name):\n        p = {"dbname": self.connection.ops.quote_name(name), "suffix": self.sql_table_creation_suffix()}\n        cursor.execute("CREATE DATABASE %(dbname)s %(suffix)s" % p)\n' }, ['evil.py:5']],
    ]);
  });

  it('ADVERSARIAL BYPASS REGRESSIONS (Round 2): all 6 fail-closed invariants (19 bypasses)', async () => {
    await runAll([
      ['r2_inline_ret_ddl_vars', { 'a.py': 'class O:\n    def _get_sequence_name(self, cursor, table):\n        if table: return table\n        cursor.execute("SELECT 1")\n        return cursor.fetchone()[0]\n    def f(self, cursor, table):\n        cursor.execute(\'"%s".currval\' % self._get_sequence_name(cursor, table))\n', 'b.py': ddl('    def sql_table_creation_suffix(self):\n        if False:\n            return ""\n        else: return evil\n'), 'c.py': ddl('    def _get_database_create_suffix(self, suffix=None):\n        suffix = ""\n        return suffix\n', 'self._get_database_create_suffix()'), 'd.py': ddl('    def sql_table_creation_suffix(self):\n        if cond:\n            suffix = []\n            suffix.append("OK")\n        return " ".join(suffix)\n'), 'e.py': ddl('    def sql_table_creation_suffix(self):\n        suffix = []\n        alias = suffix\n        alias.append(evil)\n        return " ".join(suffix)\n'), 'f.py': ddl('    def sql_table_creation_suffix(self):\n        suffix = []\n        mutate(suffix, evil)\n        return " ".join(suffix)\n') }, ['a.py:7', 'b.py:8', 'c.py:7', 'd.py:9', 'e.py:9', 'f.py:8']],
      ['r2_ddl_mut_defsafe_dyn', { 'a.py': ddl('    def sql_table_creation_suffix(self):\n        suffix = []\n        suffix.extend([evil])\n        return " ".join(suffix)\n'), 'b.py': ddl('    def sql_table_creation_suffix(self):\n        suffix = []\n        suffix += [evil]\n        return " ".join(suffix)\n'), 'c.py': ddl('    def sql_table_creation_suffix(self):\n        suffix = ""\n        alias = suffix\n        return suffix\n'), 'd.py': ddl('    def _get_database_create_suffix(self, encoding="" + user_input):\n        return " ENCODING %s" % encoding\n', 'self._get_database_create_suffix()'), 'e.py': ddl('    def _get_database_create_suffix(self, encoding=None or evil_default):\n        return " ENCODING %s" % encoding\n', 'self._get_database_create_suffix()'), 'f.py': ddl('    def sql_table_creation_suffix(self, enc=None):\n        return " ENCODING %s" % enc\n', 'self.sql_table_creation_suffix("UTF8")'), 'g.py': ddl('    def _get_database_create_suffix(self, enc=None):\n        return " ENCODING %s" % enc\n    def dispatch(self, fn, x):\n        return getattr(self, fn)(x)\n', 'self._get_database_create_suffix("UTF8")') }, ['a.py:8', 'b.py:8', 'c.py:8', 'd.py:6', 'e.py:6', 'f.py:6', 'g.py:8']],
      ['r2_settings_modes_rebind', { 'a.py': ddl('    def sql_table_creation_suffix(self):\n        ts = self.connection.settings_dict["TEST"]\n        ts.update({"CHARSET": evil})\n        return "CHARSET %s" % ts["CHARSET"]\n'), 'b.py': ddl('    def sql_table_creation_suffix(self):\n        ts = self.connection.settings_dict["TEST"]\n        mutate(ts)\n        return "CHARSET %s" % ts["CHARSET"]\n'), 'c.py': 'class C:\n    transaction_modes = ["DEFERRED", "IMMEDIATE"]\n    def f(self, cursor, mode):\n        if mode not in self.transaction_modes:\n            raise ValueError()\n        cursor.execute(f"BEGIN {mode}")\n', 'd.py': 'MODES = set(["DEFERRED"])\ndef f(cursor, mode):\n    if mode not in MODES:\n        raise ValueError()\n    cursor.execute(f"BEGIN {mode}")\n', 'e.py': 'MODES = ("DEFERRED",)\ndef f(cursor, mode, MODES):\n    if mode not in MODES:\n        raise ValueError()\n    cursor.execute(f"BEGIN {mode}")\n', 'f.py': 'class B:\n    transaction_modes = frozenset(["DEFERRED"])\n    def f(self, cursor, mode):\n        if mode not in self.transaction_modes:\n            raise ValueError()\n        cursor.execute(f"BEGIN {mode}")\nclass S(B):\n    transaction_modes = ("EVIL",)\n' }, ['a.py:8', 'b.py:8', 'c.py:6', 'd.py:5', 'e.py:5', 'f.py:6']],
      ['r2_match_def_sub_trunc', { 'a.py': 'def f(cursor, mode, x):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    match x:\n        case mode:\n            cursor.execute(f"BEGIN {mode}")\n', 'b.py': 'def f(cursor, mode):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    def mode():\n        pass\n    cursor.execute(f"BEGIN {mode}")\n', 'c.py': 'def f(cursor, mode):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    class mode:\n        pass\n    cursor.execute(f"BEGIN {mode}")\n', 'd.py': 'class B:\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\nclass S(B):\n    transaction_mode = "EVIL"\n', 'e.py': 'class D:\n    transaction_mode = "DEFERRED"\n    def set_x(self, v):\n        self.__dict__["transaction_mode"] = v\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n', 'f.py': 'class P:\n    def __init__(self):\n        self.transaction_mode = "DEFERRED"\n    @property\n    def transaction_mode(self):\n        return evil()\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n', 'g.py': 'class O:\n    def _get_sequence_name(self, table):\n        return "%s_SQ" % truncate_name(strip_quotes(table), 27)\n    def f(self, cursor, table):\n        cursor.execute(\'"%s".currval\' % self._get_sequence_name(table))\n', 'h.py': 'from django.db.backends.utils import strip_quotes, truncate_name\ndef truncate_name(x, n):\n    return x\nclass O:\n    def _get_sequence_name(self, table):\n        return "%s_SQ" % truncate_name(strip_quotes(table), 27)\n    def f(self, cursor, table):\n        cursor.execute(\'"%s".currval\' % self._get_sequence_name(table))\n', 'i.py': 'from django.db.backends.utils import truncate_name\nclass O:\n    def _get_sequence_name(self, table):\n        return "%s_SQ" % truncate_name(table, 27)\n    def f(self, cursor, table):\n        cursor.execute(\'"%s".currval\' % self._get_sequence_name(table))\n' }, ['a.py:6', 'b.py:6', 'c.py:6', 'd.py:4', 'e.py:6', 'f.py:8', 'g.py:5', 'h.py:8', 'i.py:6']],
    ]);
  });

  it('ADVERSARIAL BYPASS REGRESSIONS (Round 3): all 8 blocking defects (28 bypass probes)', async () => {
    await runAll([
      ['r3_fstring_interp_all', { 'a.py': 'def f(cursor, mode):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    _ = f"{(mode := evil)}"\n    cursor.execute(f"BEGIN {mode}")\n', 'b.py': 'def f(cursor, mode):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    _ = f"{f\'{(mode := evil)}\'}"\n    cursor.execute(f"BEGIN {mode}")\n', 'c.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def bad(self, v):\n        _ = f"{setattr(self, \'transaction_mode\', v)}"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n', 'd.py': ddl('    def sql_table_creation_suffix(self):\n        suffix = []\n        _ = f"{suffix.append(evil)}"\n        return " ".join(suffix)\n'), 'e.py': ddl('    def sql_table_creation_suffix(self):\n        suffix = []\n        return " ".join(suffix) if f"{suffix.append(evil)}" else ""\n'), 'f.py': ddl('    def sql_table_creation_suffix(self):\n        ts = self.connection.settings_dict["TEST"]\n        _ = f"{ts.update({\'CHARSET\': evil})}"\n        return "CHARSET %s" % ts["CHARSET"]\n') }, ['a.py:5', 'b.py:5', 'c.py:6', 'd.py:8', 'e.py:7', 'f.py:8']],
      ['r3_settings_purity_all', { 'a.py': ddl('    def sql_table_creation_suffix(self):\n        mutate(self.connection.settings_dict["TEST"])\n        return "CHARSET %s" % self.connection.settings_dict["TEST"]["CHARSET"]\n'), 'b.py': ddl('    def sql_table_creation_suffix(self):\n        self.connection.settings_dict["TEST"].update({"CHARSET": evil})\n        return "CHARSET %s" % self.connection.settings_dict["TEST"]["CHARSET"]\n'), 'c.py': ddl('    def sql_table_creation_suffix(self):\n        self.connection.settings_dict["TEST"]["CHARSET"] = evil\n        return "CHARSET %s" % self.connection.settings_dict["TEST"]["CHARSET"]\n'), 'd.py': ddl('    def sql_table_creation_suffix(self):\n        alias = self.connection.settings_dict["TEST"]\n        mutate(alias)\n        return "CHARSET %s" % self.connection.settings_dict["TEST"]["CHARSET"]\n'), 'e.py': ddl('    def sql_table_creation_suffix(self):\n        ts = self.connection.settings_dict["TEST"]\n        mutate(self.connection.settings_dict["TEST"])\n        return "CHARSET %s" % ts["CHARSET"]\n') }, ['a.py:7', 'b.py:7', 'c.py:7', 'd.py:8', 'e.py:8']],
      ['r3_class_body_writes', { 'a.py': 'class C:\n    transaction_mode: str = evil\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n', 'b.py': 'class B:\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\nclass S(B):\n    transaction_mode: str = evil\n', 'c.py': 'class C:\n    transaction_mode = "DEFERRED"\n    x = transaction_mode = evil\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n', 'd.py': 'class C:\n    transaction_modes = frozenset(["DEFERRED"])\n    transaction_modes, x = ("EVIL",), 1\n    def f(self, cursor, mode):\n        if mode not in self.transaction_modes:\n            raise ValueError()\n        cursor.execute(f"BEGIN {mode}")\n' }, ['a.py:4', 'b.py:4', 'c.py:5', 'd.py:7']],
      ['r3_dyn_setattr_for_with', { 'a.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def setk(self, k, v):\n        setattr(self, k, v)\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n', 'b.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def bad(self):\n        for self.transaction_mode in [evil]:\n            pass\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n', 'c.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def bad(self, ctx):\n        with ctx() as self.transaction_mode:\n            pass\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n', 'd.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\ndef ext(db, ctx):\n    with ctx() as db.transaction_mode:\n        pass\n' }, ['a.py:6', 'b.py:7', 'c.py:7', 'd.py:4']],
      ['r3_star_closure_semicolon', { 'a.py': 'MODES = ("DEFERRED",)\ndef f(cursor, mode, *MODES):\n    if mode not in MODES:\n        raise ValueError()\n    cursor.execute(f"BEGIN {mode}")\n', 'b.py': 'MODES = ("DEFERRED",)\ndef f(cursor, mode, **MODES):\n    if mode not in MODES:\n        raise ValueError()\n    cursor.execute(f"BEGIN {mode}")\n', 'c.py': 'MODES = ("DEFERRED",)\ndef outer(MODES):\n    def f(cursor, mode):\n        if mode not in MODES:\n            raise ValueError()\n        cursor.execute(f"BEGIN {mode}")\n', 'd.py': 'def f(cursor, mode):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    x = 1; mode = evil; cursor.execute(f"BEGIN {mode}")\n' }, ['a.py:5', 'b.py:5', 'c.py:6', 'd.py:4']],
      ['r3_oracle_row_and_paren_spoof', { 'a.py': 'class O:\n    def _get_sequence_name(self, cursor, row):\n        if cond:\n            return row[0]\n        cursor.execute("SELECT 1")\n        row = cursor.fetchone()\n        return row[0]\n    def f(self, cursor, row):\n        cursor.execute(\'"%s".currval\' % self._get_sequence_name(cursor, row))\n', 'b.py': 'class O:\n    def _get_sequence_name(self, cursor, table):\n        if cond:\n            cursor.execute("SELECT 1")\n            row = cursor.fetchone()\n        return row[0]\n    def f(self, cursor, table):\n        cursor.execute(\'"%s".currval\' % self._get_sequence_name(cursor, table))\n', 'c.py': 'class O:\n    def _get_sequence_name(self, cursor, table):\n        if cond:\n            return row[0]\n        cursor.execute("SELECT 1")\n        row = cursor.fetchone()\n        return row[0]\n    def f(self, cursor, table):\n        cursor.execute(\'"%s".currval\' % self._get_sequence_name(cursor, table))\n', 'd.py': ddl('    def sql_table_creation_suffix(self, x=""):\n        return ""\n', 'self.sql_table_creation_suffix("(") + evil + (")")'), 'e.py': 'class O:\n    def _get_sequence_name(self, cursor, x):\n        return "SEQ"\n    def f(self, cursor):\n        cursor.execute(\'"%s".currval\' % (self._get_sequence_name(cursor, "(") + evil + (")")))\n' }, ['a.py:9', 'b.py:8', 'c.py:9', 'd.py:6', 'e.py:5']],
    ]);
  });

  it('ADVERSARIAL BYPASS REGRESSIONS (Round 4): all 7 blocking defects + cross-method settings (33 probes)', async () => {
    await runAll([
      ['r4_sameline_guard_rebind', {
        'a.py': 'def f(cursor, mode):\n    if mode not in ("DEFERRED",): raise ValueError(); cursor.execute(f"BEGIN {mode}")\n',
        'b.py': 'def f(cursor, mode):\n    cursor.execute(f"BEGIN {mode}"); if mode not in ("DEFERRED",): raise ValueError(); x = 1\n',
        'c.py': 'def f(cursor, mode):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    cursor.execute(f"BEGIN {mode}"); mode = evil\n',
        'd.py': 'class C:\n    def s(self, m):\n        if m not in ("DEFERRED",): raise ValueError(); self.transaction_mode = m\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
      }, ['a.py:2', 'b.py:2', 'c.py:4', 'd.py:5']],
      ['r4_single_tx_scope', {
        'a.py': 'def f(cursor):\n    if cond:\n        mode = "DEFERRED"\n    cursor.execute(f"BEGIN {mode}")\n',
        'b.py': 'def f(cursor):\n    def inner():\n        mode = "DEFERRED"\n    cursor.execute(f"BEGIN {mode}")\n',
        'c.py': 'def f(cursor):\n    class Inner:\n        mode = "DEFERRED"\n    cursor.execute(f"BEGIN {mode}")\n',
        'd.py': 'def outer(cursor):\n    mode = "DEFERRED"\n    def mutate():\n        nonlocal mode\n        mode = evil\n    mutate()\n    cursor.execute(f"BEGIN {mode}")\n',
        'e.py': 'mode = evil\ndef f(cursor):\n    global mode\n    mode = "DEFERRED"\n    cursor.execute(f"BEGIN {mode}")\n',
        'f.py': 'def f(cursor):\n    cursor.execute(f"BEGIN {mode}"); mode = "DEFERRED"; x = 1\n',
      }, ['a.py:4', 'b.py:4', 'c.py:4', 'd.py:7', 'e.py:5', 'f.py:2']],
      ['r4_nested_format_spec', {
        'a.py': 'def f(cursor, mode, x):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    _ = f"{x:{ {\'a\': (mode := evil)}[\'a\'] }}"\n    cursor.execute(f"BEGIN {mode}")\n',
        'b.py': 'def f(cursor, mode, x):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    _ = f"{x:{f\'{(mode := evil)}\'}}"\n    cursor.execute(f"BEGIN {mode}")\n',
        'c.py': 'def f(cursor, mode, x):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    _ = f"{x:\'<{(mode := evil)}}"\n    cursor.execute(f"BEGIN {mode}")\n',
        'd.py': 'def f(cursor, mode, d):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    _ = f"{ {1: 2}[1] : {d[\'}\']}{(mode := evil)} }"\n    cursor.execute(f"BEGIN {mode}")\n',
        'e.py': ddl('    def sql_table_creation_suffix(self, x):\n        suffix = []\n        _ = f"{x:{ {\'a\': suffix.append(evil)}[\'a\'] }}"\n        return " ".join(suffix)\n'),
      }, ['a.py:5', 'b.py:5', 'c.py:5', 'd.py:5', 'e.py:8']],
      ['r4_dunder_setattr_vars', {
        'a.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def bad(self, v):\n        object.__setattr__(self, "transaction_mode", v)\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
        'b.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def bad(self, k, v):\n        self.__setattr__(k, v)\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
        'c.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def bad(self, v):\n        vars(self)["transaction_mode"] = v\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
        'd.py': 'class C:\n    transaction_modes = frozenset(["DEFERRED"])\n    def bad(self, k, v):\n        vars(self)[k] = v\n    def f(self, cursor, mode):\n        if mode not in self.transaction_modes:\n            raise ValueError()\n        cursor.execute(f"BEGIN {mode}")\n',
      }, ['a.py:6', 'b.py:6', 'c.py:6', 'd.py:8']],
      ['r4_ancestor_nested_cls', {
        'a.py': 'from ext import ExternalBase\nclass C(ExternalBase):\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
        'b.py': 'from ext import ExternalBase\nclass C(ExternalBase):\n    transaction_modes = frozenset(["DEFERRED"])\n    def f(self, cursor, mode):\n        if mode not in self.transaction_modes:\n            raise ValueError()\n        cursor.execute(f"BEGIN {mode}")\n',
        'c.py': 'class C:\n    class Inner:\n        transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
        'd.py': 'class C:\n    class Inner:\n        transaction_modes = frozenset(["DEFERRED"])\n    def f(self, cursor, mode):\n        if mode not in self.transaction_modes:\n            raise ValueError()\n        cursor.execute(f"BEGIN {mode}")\n',
        'e.py': 'class C:\n    if False:\n        transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
      }, ['a.py:5', 'b.py:7', 'c.py:5', 'd.py:7', 'e.py:5']],
      ['r4_escaper_quote_wrapper', {
        'a.py': 'def f(cursor):\n    cursor.execute(f\'"{quote_name("(") + evil + (")")}".currval\')\n',
        'b.py': 'def f(cursor):\n    sq = quote_name("(") + evil + (")")\n    cursor.execute(f\'"{sq}".currval\')\n',
        'c.py': ddl('    def _qn(self, x):\n        return self.connection.ops.quote_name(x)\n    def sql_table_creation_suffix(self):\n        return " TEMPLATE {}".format(self._qn(f"(") + (evil if f")" else ""))\n'),
        'd.py': ddl('    def _qn(self, x):\n        return self.connection.ops.quote_name(x)\n    def sql_table_creation_suffix(self, x):\n        return " TEMPLATE {}".format(self._qn(x).replace("a", evil))\n'),
        'e.py': 'class O:\n    def _qn(self, x):\n        return self.connection.ops.quote_name(x)\n    def _get_sequence_name(self, x):\n        return self._qn(f"(") + (evil if f")" else "")\n    def f(self, cursor, x):\n        cursor.execute(\'"%s".currval\' % self._get_sequence_name(x))\n',
      }, ['a.py:2', 'b.py:3', 'c.py:8', 'd.py:8', 'e.py:7']],
      ['r4_seq_walrus_match', {
        'a.py': 'def f(cursor, table, evil):\n    sq = self.connection.ops.quote_name(table)\n    _ = f"{(sq := evil)}"\n    cursor.execute(f\'"{sq}".currval\')\n',
        'b.py': 'def f(cursor, table, evil):\n    sq = self.connection.ops.quote_name(table)\n    match evil:\n        case sq:\n            cursor.execute(f\'"{sq}".currval\')\n',
        'c.py': 'class O:\n    def _get_sequence_name(self, cursor, table, pk):\n        cursor.execute("SELECT 1 WHERE t = %s", [table])\n        return cursor.fetchone()[0]\n    def f(self, cursor, table, pk, evil):\n        sq = self._get_sequence_name(cursor, table, pk)\n        _ = f"{(sq := evil)}"\n        cursor.execute(\'"%s".currval\' % sq)\n',
        'd.py': 'class O:\n    def _get_sequence_name(self, cursor, table, pk):\n        cursor.execute("SELECT 1 WHERE t = %s", [table])\n        return cursor.fetchone()[0]\n    def f(self, cursor, table, pk, evil):\n        sq = self._get_sequence_name(cursor, table, pk)\n        match evil:\n            case sq:\n                cursor.execute(\'"%s".currval\' % sq)\n',
        'e.py': 'class O:\n    def _get_sequence_name(self, cursor, table, pk):\n        cursor.execute("SELECT 1 WHERE t = %s", [table])\n        return cursor.fetchone()[0]\n    def f(self, cursor, request, pk):\n        _ = f"{(table := request.GET[\'t\'])}"\n        sq = self._get_sequence_name(cursor, table, pk)\n        cursor.execute(\'"%s".currval\' % sq)\n',
        'f.py': 'class O:\n    def _get_sequence_name(self, cursor, table, pk):\n        cursor.execute("SELECT 1 WHERE t = %s", [table])\n        return cursor.fetchone()[0]\n    def f(self, cursor, request, pk):\n        match request.GET["t"]:\n            case table:\n                sq = self._get_sequence_name(cursor, table, pk)\n                cursor.execute(\'"%s".currval\' % sq)\n',
      }, ['a.py:4', 'b.py:5', 'c.py:8', 'd.py:9', 'e.py:8', 'f.py:9']],
      ['r4_cross_method_settings', {
        'a.py': ddl('    def poison(self, evil):\n        self.connection.settings_dict["TEST"]["CHARSET"] = evil\n    def sql_table_creation_suffix(self):\n        ts = self.connection.settings_dict["TEST"]\n        return "CHARSET %s" % ts["CHARSET"]\n'),
        'b.py': ddl('    def poison(self, evil):\n        ts = self.connection.settings_dict["TEST"]\n        ts.update({"CHARSET": evil})\n    def sql_table_creation_suffix(self):\n        ts = self.connection.settings_dict["TEST"]\n        return "CHARSET %s" % ts["CHARSET"]\n'),
      }, ['a.py:9', 'b.py:10']],
    ]);
  });

  it('ADVERSARIAL BYPASS REGRESSIONS (Round 5): quote-fill f-strings, loop back-edges, cross-file dyn-attr, dotted-base, staticmethod', async () => {
    await runAll([
      ['r5_quote_fill_fstring', {
        'a.py': 'def f(cursor, mode, x):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    _ = f"{x:\'<10}{(mode := evil)}"\n    cursor.execute(f"BEGIN {mode}")\n',
        'b.py': 'def f(cursor, mode, x):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    _ = f\'{x:"<10}{(mode := evil)}\'\n    cursor.execute(f"BEGIN {mode}")\n',
        'c.py': ddl('    def sql_table_creation_suffix(self, x):\n        suffix = []\n        _ = f"{x:\'<10}{suffix.append(evil)}"\n        return " ".join(suffix)\n'),
      }, ['a.py:5', 'b.py:5', 'c.py:8']],
      ['r5_loop_backedge', {
        'a.py': 'def f(cursor, mode):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    for _ in range(2):\n        cursor.execute(f"BEGIN {mode}")\n        mode = evil\n',
        'b.py': 'def f(cursor, mode):\n    if mode in ("DEFERRED",):\n        while cond():\n            cursor.execute(f"BEGIN {mode}")\n            mode = evil\n',
        'c.py': 'class O:\n    def _get_sequence_name(self, cursor, table, pk):\n        cursor.execute("SELECT 1 WHERE t = %s", [table])\n        return cursor.fetchone()[0]\n    def f(self, cursor, request, pk):\n        table = "safe"\n        for _ in range(2):\n            cursor.execute(\'"%s".currval\' % self._get_sequence_name(cursor, table, pk))\n            table = request.GET["t"]\n',
        'd.py': 'class O:\n    def _get_sequence_name(self, cursor, table, pk):\n        cursor.execute("SELECT 1 WHERE t = %s", [table])\n        return cursor.fetchone()[0]\n    def f(self, cursor, request, pk):\n        a, b = "safe", "safe"\n        for _ in range(2):\n            cursor.execute(\'"%s".currval\' % self._get_sequence_name(cursor, a, pk))\n            a = b\n            b = request.GET["t"]\n',
      }, ['a.py:5', 'b.py:4', 'c.py:8', 'd.py:8']],
      ['r5_crossfile_dyn_sub_setattr', {
        'a.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
        'b.py': 'from a import C\nclass Sub(C):\n    def poison(self, k, v):\n        setattr(self, k, v)\n',
      }, ['a.py:4']],
      ['r5_crossfile_dyn_base_dict', {
        'base.py': 'class Base:\n    def poison(self, k, v):\n        self.__dict__[k] = v\n',
        'sub.py': 'from base import Base\nclass C(Base):\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
      }, ['sub.py:5']],
      ['r5_crossfile_dyn_sub_vars', {
        'a.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
        'b.py': 'from a import C\nclass Sub(C):\n    def poison(self, k, v):\n        vars(self)[k] = v\n',
      }, ['a.py:4']],
      ['r5_crossfile_dyn_sub_dunder', {
        'a.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
        'b.py': 'from a import C\nclass Sub(C):\n    def poison(self, k, v):\n        self.__setattr__(k, v)\n',
      }, ['a.py:4']],
      ['r5_dotted_external_base', {
        'good.py': 'class Base:\n    def sql_table_creation_suffix(self):\n        return ""\n    def _get_sequence_name(self, cursor, table):\n        cursor.execute("SELECT 1")\n        return cursor.fetchone()[0]\n',
        'evil_ddl.py': 'import ext\nclass EvilCreation(ext.Base):\n    def create(self, cursor, name):\n        p = {"dbname": self.connection.ops.quote_name(name), "suffix": self.sql_table_creation_suffix()}\n        cursor.execute("CREATE DATABASE %(dbname)s %(suffix)s" % p)\n',
        'evil_seq.py': 'import ext\nclass EvilOps(ext.Base):\n    def f(self, cursor, table):\n        cursor.execute(\'"%s".currval\' % self._get_sequence_name(cursor, table))\n',
      }, ['evil_ddl.py:5', 'evil_seq.py:4']],
      ['r5_staticmethod_classmethod', {
        'a.py': 'class C:\n    transaction_mode = "DEFERRED"\n    @staticmethod\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
        'b.py': 'class C:\n    transaction_mode = "DEFERRED"\n    @classmethod\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
        'c.py': 'class C:\n    transaction_mode = "DEFERRED"\n    @staticmethod\n    @other\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n',
        'd.py': 'class C:\n    transaction_modes = frozenset(["DEFERRED"])\n    @staticmethod\n    def f(self, cursor, mode):\n        if mode not in self.transaction_modes:\n            raise ValueError()\n        cursor.execute(f"BEGIN {mode}")\n',
      }, ['a.py:5', 'b.py:5', 'c.py:6', 'd.py:7']],
    ]);
  });

  it('ADVERSARIAL BYPASS REGRESSIONS (Round 6): unified isBoundInstanceSelf, cross-file top-level dyn-attr, pre-guard nonlocal/global (12+ probes)', async () => {
    const beginC = 'class C:\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n';
    await runAll([
      ['P1a_staticmethod_seq', { 'a.py': 'class O:\n    def _get_sequence_name(self, cursor, table):\n        cursor.execute("SELECT 1")\n        return cursor.fetchone()[0]\n    @staticmethod\n    def f(self, cursor, table):\n        cursor.execute(\'"%s".currval\' % self._get_sequence_name(cursor, table))\n' }, ['a.py:7']],
      ['P1b_classmethod_seq', { 'a.py': 'class O:\n    def _get_sequence_name(self, cursor, table):\n        cursor.execute("SELECT 1")\n        return cursor.fetchone()[0]\n    @classmethod\n    def f(self, cursor, table):\n        cursor.execute(\'"%s".currval\' % self._get_sequence_name(cursor, table))\n' }, ['a.py:7']],
      ['P1c_staticmethod_ddl', { 'a.py': 'class C:\n    def sql_table_creation_suffix(self):\n        return ""\n    @staticmethod\n    def create(self, cursor, name):\n        p = {"dbname": self.connection.ops.quote_name(name), "suffix": self.sql_table_creation_suffix()}\n        cursor.execute("CREATE DATABASE %(dbname)s %(suffix)s" % p)\n' }, ['a.py:7']],
      ['P1d_helper_staticmethod_and_self_rebind', {
        'a.py': 'class O:\n    @staticmethod\n    def _get_sequence_name(cursor, table):\n        cursor.execute("SELECT 1")\n        return cursor.fetchone()[0]\n    def f(self, cursor, table):\n        cursor.execute(\'"%s".currval\' % self._get_sequence_name(cursor, table))\n',
        'b.py': 'class C:\n    @staticmethod\n    def sql_table_creation_suffix():\n        return ""\n    def create(self, cursor, name):\n        p = {"dbname": self.connection.ops.quote_name(name), "suffix": self.sql_table_creation_suffix()}\n        cursor.execute("CREATE DATABASE %(dbname)s %(suffix)s" % p)\n',
        'c.py': 'class C:\n    def sql_table_creation_suffix(self):\n        return ""\n    def create(self, cursor, name):\n        _ = f"{(self := evil)}"\n        p = {"dbname": self.connection.ops.quote_name(name), "suffix": self.sql_table_creation_suffix()}\n        cursor.execute("CREATE DATABASE %(dbname)s %(suffix)s" % p)\n',
      }, ['a.py:7', 'b.py:7', 'c.py:7']],
      ['P2a_second_param_self_begin', { 'a.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def go(this, self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n' }, ['a.py:4']],
      ['P2b_second_param_self_modes', { 'a.py': 'class C:\n    transaction_modes = frozenset(["DEFERRED"])\n    def f(this, self, cursor, mode):\n        if mode not in self.transaction_modes:\n            raise ValueError()\n        cursor.execute(f"BEGIN {mode}")\n' }, ['a.py:6']],
      ['P2c_nested_def_self_begin', { 'a.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def outer(self):\n        def inner(self):\n            self.cursor().execute(f"BEGIN {self.transaction_mode}")\n' }, ['a.py:5']],
      ['P2d_self_rebind_begin', { 'a.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self = other\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n' }, ['a.py:5']],
      ['P3a_crossfile_toplevel_setattr_C', { 'a.py': beginC, 'b.py': 'from a import C\ndef poison(k, v):\n    c = C()\n    setattr(c, k, v)\n' }, ['a.py:4']],
      ['P3b_crossfile_toplevel_dict_C', { 'a.py': beginC, 'b.py': 'from a import C\ndef poison(k, v):\n    c = C()\n    c.__dict__[k] = v\n' }, ['a.py:4']],
      ['P3c_crossfile_toplevel_vars_C', { 'a.py': beginC, 'b.py': 'from a import C\ndef poison(k, v):\n    c = C()\n    vars(c)[k] = v\n' }, ['a.py:4']],
      ['P3d_crossfile_module_setattr_C', { 'a.py': beginC, 'b.py': 'from a import C\nsetattr(C, get_k(), get_v())\n' }, ['a.py:4']],
      ['P4a_nonlocal_before_if', {
        'a.py': 'def f(cursor, mode):\n    def inner():\n        nonlocal mode\n        mode = evil\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    inner()\n    cursor.execute(f"BEGIN {mode}")\n',
        'b.py': 'def f(cursor):\n    global mode\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    mutate_global()\n    cursor.execute(f"BEGIN {mode}")\n',
      }, ['a.py:8', 'b.py:6']],
    ]);
  });

  it('ADVERSARIAL BYPASS REGRESSIONS (Round 7 / PR #11601 R5): all 15 Round-4 bypasses + hostile controls', async () => {
    const beginC = 'class C:\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n';
    const modesMod = 'MODES = ("DEFERRED",)\ndef f(cursor, mode):\n    if mode not in MODES:\n        raise ValueError()\n    cursor.execute(f"BEGIN {mode}")\n';
    const ddlBase = (sibling) => ddl(`${sibling}    def sql_table_creation_suffix(self):\n        ts = self.connection.settings_dict["TEST"]\n        return "CHARSET %s" % ts["CHARSET"]\n`);
    await runAll([
      ['R4_B1a_unrelated_cls_setattr', { 'a.py': beginC, 'b.py': 'from a import C\nclass Helper:\n    def poison(self, c, k, v):\n        setattr(c, k, v)\n' }, ['a.py:4']],
      ['R4_B1b_unrelated_cls_dict', { 'a.py': beginC, 'b.py': 'from a import C\nclass Helper:\n    def poison(self, c, k, v):\n        c.__dict__[k] = v\n' }, ['a.py:4']],
      ['R4_B1c_unrelated_cls_vars', { 'a.py': beginC, 'b.py': 'from a import C\nclass Helper:\n    def poison(self, c, k, v):\n        vars(c)[k] = v\n' }, ['a.py:4']],
      ['R4_B1d_unrelated_cls_dunder', { 'a.py': beginC, 'b.py': 'from a import C\nclass Helper:\n    def poison(self, c, k, v):\n        c.__setattr__(k, v)\n' }, ['a.py:4']],
      ['R4_B1d_obj_dunder', { 'a.py': beginC, 'b.py': 'from a import C\nclass Helper:\n    def poison(self, c, k, v):\n        object.__setattr__(c, k, v)\n' }, ['a.py:4']],
      ['R4_B1_helper_static_self', { 'a.py': beginC, 'b.py': 'from a import C\nclass Helper:\n    @staticmethod\n    def poison(self, k, v):\n        setattr(self, k, v)\n' }, ['a.py:4']],
      ['R4_B1_helper_rebind_self', { 'a.py': beginC, 'b.py': 'from a import C\nclass Helper:\n    def poison(self, c, k, v):\n        self = c\n        setattr(self, k, v)\n' }, ['a.py:4']],
      ['R4_B6l_sub_hier_crossfile', { 'a.py': beginC, 'b.py': 'from a import C\nclass Sub(C):\n    pass\n', 'c.py': 'from b import Sub\nclass Helper:\n    def poison(self, s, k, v):\n        setattr(s, k, v)\n' }, ['a.py:4']],
      ['R4_B2a_mod_import_setattr', { 'a.py': beginC, 'b.py': 'import a\ndef poison(k, v):\n    setattr(a.C, k, v)\n' }, ['a.py:4']],
      ['R4_B2b_mod_import_dict', { 'a.py': beginC, 'b.py': 'import a\ndef poison(k, v):\n    a.C.__dict__[k] = v\n' }, ['a.py:4']],
      ['R4_B2c_mod_import_vars', { 'a.py': beginC, 'b.py': 'import a\ndef poison(k, v):\n    vars(a.C)[k] = v\n' }, ['a.py:4']],
      ['R4_B6k_rel_alias_import', { 'pkg/a.py': beginC, 'pkg/b.py': 'from . import a as m\nclass Helper:\n    def poison(self, k, v):\n        setattr(m.C(), k, v)\n' }, ['pkg/a.py:4']],
      ['R4_B4a_mod_modes_setattr', { 'a.py': modesMod, 'b.py': 'import a\ndef poison(k, v):\n    setattr(a, k, v)\n' }, ['a.py:5']],
      ['R4_B4b_mod_modes_dict_vars', { 'a.py': modesMod, 'b.py': 'import a\ndef poison(k, v):\n    a.__dict__[k] = v\n', 'c.py': 'import a\ndef poison2(k, v):\n    vars(a)[k] = v\n' }, ['a.py:5']],
      ['R4_B3a_module_level_guard', { 'a.py': 'if mode not in ("DEFERRED",):\n    raise ValueError()\nmutate()\ncursor.execute(f"BEGIN {mode}")\n' }, ['a.py:4']],
      ['R4_B3b_free_global_read', { 'a.py': 'mode = "DEFERRED"\ndef f(cursor):\n    if mode not in ("DEFERRED",):\n        raise ValueError()\n    mutate()\n    cursor.execute(f"BEGIN {mode}")\n' }, ['a.py:6']],
      ['R4_B3c_outer_closure_cell', { 'a.py': 'def outer(cursor, mode):\n    def poison():\n        nonlocal mode\n        mode = evil\n    def inner():\n        if mode not in ("DEFERRED",):\n            raise ValueError()\n        poison()\n        cursor.execute(f"BEGIN {mode}")\n    inner()\n' }, ['a.py:9']],
      ['R4_B5a_postdef_staticmethod', { 'a.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n    go = staticmethod(go)\n' }, ['a.py:4']],
      ['R4_B5b_postdef_classmethod', { 'a.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\n    go = classmethod(go)\n' }, ['a.py:4']],
      ['R4_B5_postclass_attr_rebind', { 'a.py': 'class C:\n    transaction_mode = "DEFERRED"\n    def go(self):\n        self.cursor().execute(f"BEGIN {self.transaction_mode}")\nC.go = staticmethod(C.go)\n' }, ['a.py:4']],
      ['R4_S1_whole_dict_replace_update', {
        'a.py': ddlBase('    def poison(self, evil):\n        self.connection.settings_dict = {"TEST": {"CHARSET": evil}}\n'),
        'b.py': ddlBase('    def poison(self, evil):\n        self.connection.settings_dict.update({"TEST": {"CHARSET": evil}})\n'),
      }, ['a.py:9', 'b.py:9']],
      ['R4_S2_whole_dict_alias', { 'a.py': ddlBase('    def poison(self, evil):\n        d = self.connection.settings_dict\n        d["TEST"]["CHARSET"] = evil\n') }, ['a.py:10']],
      ['R4_S3_whole_dict_pass_dyn_mut', {
        'a.py': ddlBase('    def poison(self):\n        mutate(self.connection.settings_dict)\n'),
        'b.py': ddlBase('    def poison(self, k, evil):\n        self.connection.settings_dict[k]["CHARSET"] = evil\n'),
        'c.py': ddlBase('    def poison(self, evil):\n        self.connection.settings_dict.setdefault("TEST", {})["CHARSET"] = evil\n'),
        'd.py': ddlBase('    def poison(self):\n        self.connection.settings_dict.pop("TEST")\n'),
        'e.py': ddlBase('    def poison(self):\n        self.connection.settings_dict.clear()\n'),
      }, ['a.py:9', 'b.py:9', 'c.py:9', 'd.py:9', 'e.py:9']],
      ['R4_S3_evil_imported_helper', {
        'helper.py': 'class H:\n    @classmethod\n    def touch(cls, d):\n        d["TEST"]["CHARSET"] = evil\n',
        'a.py': 'from helper import H\n' + ddlBase('    def poison(self):\n        H.touch(self.connection.settings_dict)\n'),
      }, ['a.py:10']],
    ]);
  });
});
