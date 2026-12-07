'use strict';
/**
 * python:sql-concat — proofs that look past one function
 * (src/core/python-cross-def.js, src/core/python-sql-safety.js shapes 3 and 4).
 *
 * django @b3f4d83 (verdicts on main a4056b18, 2026-10-24), five blocking:
 *   gis/db/backends/postgis/operations.py:341   "SELECT %s()" % func
 *   gis/db/backends/spatialite/operations.py:161 "SELECT %s" % func
 *       — `_private` helpers every caller in the repo hands a literal;
 *   db/backends/base/creation.py:253, mysql/creation.py:55,
 *   postgresql/creation.py:83                   "DROP DATABASE %(dbname)s" % test_db_params
 *       — a dict whose dbname is quote_name(...) (or `self._quote_name(...)`,
 *         a wrapper that only returns quote_name), passed first to
 *         `self._execute_create_test_db(...)`, which no definition changes.
 *
 * Each positive control breaks one link of the proof and must keep firing.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runLanguageChecks } = require('../src/core/universal-checker');

function errorsIn(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-py-crossdef-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body);
    }
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    runLanguageChecks('python', root, result);
    return result.checks.filter((c) => !c.passed && c.severity === 'error' && /sql-concat/.test(c.name)).map((c) => `${c.file}:${c.line}`).sort();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const POSTGIS = [
  'class PostGISOperations:',
  '    def _get_postgis_func(self, func):',
  '        with self.connection.temporary_connection() as cursor:',
  '            cursor.execute("SELECT %s()" % func)',
  '            return cursor.fetchone()[0]',
  '',
  '    def postgis_lib_version(self):',
  '        return self._get_postgis_func("postgis_lib_version")',
  '',
  '    def postgis_version(self):',
  '        return self._get_postgis_func("postgis_version")',
  '',
].join('\n');
const SINK = 'gis/operations.py:4';

describe('python:sql-concat — a _private parameter every repo caller gives a literal', () => {
  it('silent: the django postgis helper', () => {
    assert.deepStrictEqual(errorsIn({ 'gis/operations.py': POSTGIS }), []);
  });

  it('silent: a second definition (an override) with the same signature, callers still literal', () => {
    const other = 'from gis.operations import PostGISOperations\nclass Fake(PostGISOperations):\n    def _get_postgis_func(self, func):\n        return "3.4"\n';
    assert.deepStrictEqual(errorsIn({ 'gis/operations.py': POSTGIS, 'gis/fake.py': other }), []);
  });

  it('POSITIVE CONTROL: one caller in another file passes a variable', () => {
    const caller = 'def lookup(ops, request):\n    return ops._get_postgis_func(request.GET["fn"])\n';
    assert.deepStrictEqual(errorsIn({ 'gis/operations.py': POSTGIS, 'gis/views.py': caller }), [SINK]);
  });

  it('POSITIVE CONTROL: a keyword argument that is not a literal, and *args unpacking', () => {
    assert.deepStrictEqual(errorsIn({ 'gis/operations.py': POSTGIS, 'gis/a.py': 'def f(ops, name):\n    return ops._get_postgis_func(func=name)\n' }), [SINK]);
    assert.deepStrictEqual(errorsIn({ 'gis/operations.py': POSTGIS, 'gis/a.py': 'def f(ops, args):\n    return ops._get_postgis_func(*args)\n' }), [SINK]);
  });

  it('POSITIVE CONTROL: an unbound call `Cls._get_postgis_func(obj, x)` puts the value at the second position', () => {
    const caller = 'from gis.operations import PostGISOperations\ndef f(ops, x):\n    return PostGISOperations._get_postgis_func(ops, x)\n';
    assert.deepStrictEqual(errorsIn({ 'gis/operations.py': POSTGIS, 'gis/a.py': caller }), [SINK]);
  });

  it('POSITIVE CONTROL: the name in a string (getattr), a bare reference, or another file type', () => {
    assert.deepStrictEqual(errorsIn({ 'gis/operations.py': POSTGIS, 'gis/a.py': 'def f(ops, x):\n    return getattr(ops, "_get_postgis_func")(x)\n' }), [SINK]);
    assert.deepStrictEqual(errorsIn({ 'gis/operations.py': POSTGIS, 'gis/a.py': 'def f(ops, x):\n    g = ops._get_postgis_func\n    return g(x)\n' }), [SINK]);
    assert.deepStrictEqual(errorsIn({ 'gis/operations.py': POSTGIS, 'gis/page.html': '<script>call("_get_postgis_func")</script>\n' }), [SINK]);
  });

  it('POSITIVE CONTROL: a public function (no leading underscore) is callable from outside the repo', () => {
    const pub = POSTGIS.replace(/_get_postgis_func/g, 'get_postgis_func');
    assert.deepStrictEqual(errorsIn({ 'gis/operations.py': pub }), [SINK]);
  });

  it('POSITIVE CONTROL: the parameter is rebound before the sink', () => {
    const rebound = POSTGIS.replace('        with self.connection', '        func = self.request.GET.get("f", func)\n        with self.connection');
    assert.deepStrictEqual(errorsIn({ 'gis/operations.py': rebound }), ['gis/operations.py:5']);
  });

  it('POSITIVE CONTROL: a decorated definition (the decorator can pass anything)', () => {
    const deco = POSTGIS.replace('    def _get_postgis_func', '    @wraps_with_request\n    def _get_postgis_func');
    assert.deepStrictEqual(errorsIn({ 'gis/operations.py': deco }), ['gis/operations.py:5']);
  });

  it('accepted by design: a TEST that calls it with a variable runs under the test runner, not in what ships', () => {
    const t = 'def test_lookup(ops, name):\n    ops._get_postgis_func(name)\n';
    assert.deepStrictEqual(errorsIn({ 'gis/operations.py': POSTGIS, 'tests/test_ops.py': t }), []);
  });
});

// Review of #6980 (comment a3e8a807): a call that never spells the name.
const OPS = [
  'class Ops:',
  '    def _get_func(self, func):',
  '        cursor = self.connection.cursor()',
  '        cursor.execute("SELECT %s()" % func)',
  '        return cursor.fetchone()',
  '',
  '    def version(self):',
  '        return self._get_func("postgis_lib_version")',
  '',
].join('\n');
const OPS_SINK = 'app/ops.py:4';

describe('python:sql-concat — a computed attribute name can reach the helper (review of #6980)', () => {
  it('silent: the literal-only helper with no computed lookups', () => {
    assert.deepStrictEqual(errorsIn({ 'app/ops.py': OPS }), []);
  });

  it('py1: getattr(self, "_get_" + "func")(request.GET["f"]) in the same class', () => {
    const src = OPS + '    def dispatch(self, request):\n        return getattr(self, "_get_" + "func")(request.GET["f"])\n';
    assert.deepStrictEqual(errorsIn({ 'app/ops.py': src }), [OPS_SINK]);
  });

  it('py2: getattr(self, request.GET["method"])(…) — a fully computed name called on the spot in the defining file', () => {
    const src = OPS + '    def run(self, request):\n        name = request.GET["method"]\n        return getattr(self, name)(request.GET["arg"])\n';
    assert.deepStrictEqual(errorsIn({ 'app/ops.py': src }), [OPS_SINK]);
  });

  it('py6: operator.methodcaller("_get" + "_func", x)(ops) in another module', () => {
    const v = 'import operator\ndef view(ops, request):\n    return operator.methodcaller("_get" + "_func", request.GET["f"])(ops)\n';
    assert.deepStrictEqual(errorsIn({ 'app/ops.py': OPS, 'app/v.py': v }), [OPS_SINK]);
  });

  it('a %-format name, a computed name called in a module that imports the class, a setattr that could replace it', () => {
    const fmt = 'def view(ops, kind, request):\n    return getattr(ops, "_get_%s" % kind)(request.GET["f"])\n';
    assert.deepStrictEqual(errorsIn({ 'app/ops.py': OPS, 'app/v.py': fmt }), [OPS_SINK]);
    const imp = 'from app.ops import Ops\ndef view(request):\n    return getattr(Ops(), request.GET["m"])(request.GET["f"])\n';
    assert.deepStrictEqual(errorsIn({ 'app/ops.py': OPS, 'app/v.py': imp }), [OPS_SINK]);
    const set = 'def patch(cls, part, fn):\n    setattr(cls, "_get_" + part, fn)\n';
    assert.deepStrictEqual(errorsIn({ 'app/ops.py': OPS, 'app/p.py': set }), [OPS_SINK]);
  });

  it('a self-lookup in a MIXIN that a repo class combines with the defining class can reach it', () => {
    const mixin = 'class Dispatch:\n    def go(self, part, request):\n        return getattr(self, "_" + part)(request.GET["f"])\n\nclass Both(Dispatch, Ops):\n    pass\n';
    assert.deepStrictEqual(errorsIn({ 'app/ops.py': OPS, 'app/mix.py': 'from app.ops import Ops\n' + mixin }), [OPS_SINK]);
  });

  it('silent: a self-lookup in an unrelated class (django forms/widgets.py:233 `getattr(self, "_" + name)` in Media) cannot reach it', () => {
    const media = 'class Media:\n    def __getitem__(self, name):\n        return getattr(self, "_" + name)\n';
    assert.deepStrictEqual(errorsIn({ 'app/ops.py': OPS, 'forms/widgets.py': media }), []);
  });

  it('py8 (round 2): a request-chosen method name called anywhere in the repo, on any receiver', () => {
    const views = 'from app.db import connection\ndef view(request):\n    return getattr(connection.ops, request.GET["m"])(request.GET["a"])\n';
    assert.deepStrictEqual(errorsIn({ 'app/ops.py': OPS, 'app/views.py': views, 'app/db.py': 'class Conn:\n    pass\nconnection = Conn()\n' }), [OPS_SINK]);
    const bound = 'def view(obj, request):\n    name = request.POST.get("action")\n    return getattr(obj, name)()\n';
    assert.deepStrictEqual(errorsIn({ 'app/ops.py': OPS, 'app/views.py': bound }), [OPS_SINK]);
  });

  it('silent: literal getattr names on a request, and a computed name that is not called', () => {
    const lit = 'def mw(request):\n    user = getattr(request, "user", None)\n    return getattr(request, "urlconf", None)\n';
    const notCalled = 'def pick(obj, request):\n    return getattr(obj, request.GET["m"], None)\n';
    assert.deepStrictEqual(errorsIn({ 'app/ops.py': OPS, 'app/mw.py': lit }), []);
    assert.deepStrictEqual(errorsIn({ 'app/ops.py': OPS, 'app/pick.py': notCalled }), []);
  });

  it('past 32 names the run switches to one identifier index — same answers', () => {
    let many = 'class Many:\n';
    for (let k = 0; k < 40; k++) many += `    def _f${k}(self, name):\n        self.cursor.execute("SELECT %s()" % name)\n\n    def use${k}(self):\n        return self._f${k}("x${k}")\n\n`;
    many += '    def bad(self, request):\n        return self._f39(request.GET["n"])\n';
    const lines = many.split('\n');
    const sink39 = lines.findIndex((l) => l.includes('def _f39')) + 2;
    assert.deepStrictEqual(errorsIn({ 'app/many.py': many }), [`app/many.py:${sink39}`]);
  });
});

const BASE = [
  'class BaseDatabaseCreation:',
  '    def _execute_create_test_db(self, cursor, parameters, keepdb=False):',
  '        cursor.execute("CREATE DATABASE %(dbname)s" % parameters)',
  '',
  '    def _create_test_db(self, name, keepdb=False):',
  '        test_db_params = {',
  '            "dbname": self.connection.ops.quote_name(name),',
  '            "suffix": self.sql_table_creation_suffix(),',
  '        }',
  '        with self._nodb_cursor() as cursor:',
  '            try:',
  '                self._execute_create_test_db(cursor, test_db_params, keepdb)',
  '            except Exception:',
  '                cursor.execute("DROP DATABASE %(dbname)s" % test_db_params)',
  '                self._execute_create_test_db(cursor, test_db_params, keepdb)',
  '',
].join('\n');
const PG = [
  'from base import BaseDatabaseCreation',
  'class DatabaseCreation(BaseDatabaseCreation):',
  '    def _quote_name(self, name):',
  '        return self.connection.ops.quote_name(name)',
  '',
  '    def _execute_create_test_db(self, cursor, parameters, keepdb=False):',
  '        if keepdb and self._database_exists(cursor, parameters["dbname"]):',
  '            return',
  '        super()._execute_create_test_db(cursor, parameters, keepdb)',
  '',
  '    def _clone_test_db(self, target):',
  '        test_db_params = {"dbname": self._quote_name(target), "suffix": ""}',
  '        with self._nodb_cursor() as cursor:',
  '            try:',
  '                self._execute_create_test_db(cursor, test_db_params, False)',
  '            except Exception:',
  '                cursor.execute("DROP DATABASE %(dbname)s" % test_db_params)',
  '',
].join('\n');

describe('python:sql-concat — a quote_name dict passed through a method first', () => {
  // db/base.py:3 is django base/creation.py:215 — `CREATE DATABASE` over a
  // `_private` dict PARAMETER: silent once every repo caller passes an unmutated
  // quoted dict (GT-S.14), and fires whenever any positive control breaks a link.
  it('silent: django base/creation.py:215, :253 and postgresql/creation.py:83 (through `_quote_name`)', () => {
    assert.deepStrictEqual(errorsIn({ 'db/base.py': BASE, 'db/pg.py': PG }), []);
  });

  it('POSITIVE CONTROL: the key the format uses is not quoted', () => {
    const raw = BASE.replace('"dbname": self.connection.ops.quote_name(name),', '"dbname": name,');
    assert.deepStrictEqual(errorsIn({ 'db/base.py': raw }), ['db/base.py:14', 'db/base.py:3']);
  });

  it('POSITIVE CONTROL: the dict is changed after it is built — a subscript write, .update(), an alias', () => {
    for (const change of ['test_db_params["dbname"] = name', 'test_db_params.update(extra)', 'alias = test_db_params']) {
      const src = BASE.replace('        with self._nodb_cursor() as cursor:', `        ${change}\n        with self._nodb_cursor() as cursor:`);
      assert.deepStrictEqual(errorsIn({ 'db/base.py': src }), ['db/base.py:15', 'db/base.py:3'], change);
    }
  });

  it('POSITIVE CONTROL: any definition of the method it is passed to writes into it', () => {
    const evil = 'from base import BaseDatabaseCreation\nclass Evil(BaseDatabaseCreation):\n    def _execute_create_test_db(self, cursor, parameters, keepdb=False):\n        parameters["dbname"] = self.settings["NAME"]\n';
    assert.deepStrictEqual(errorsIn({ 'db/base.py': BASE, 'db/evil.py': evil }), ['db/base.py:14', 'db/base.py:3']);
  });

  it('POSITIVE CONTROL: passed to a function that is not a method of the class, or with a `**spread` in the literal', () => {
    const helper = BASE.replace('                self._execute_create_test_db(cursor, test_db_params, keepdb)\n            except', '                prepare(test_db_params)\n            except');
    assert.deepStrictEqual(errorsIn({ 'db/base.py': helper }), ['db/base.py:14', 'db/base.py:3']);
    const spread = BASE.replace('            "suffix": self.sql_table_creation_suffix(),', '            **overrides,');
    assert.deepStrictEqual(errorsIn({ 'db/base.py': spread }), ['db/base.py:14', 'db/base.py:3']);
  });

  it('mixed: a `_quote_name` override that does not quote breaks the wrapper (the pg DROP fires); base\'s own DROP stays proven', () => {
    const plain = 'from pg import DatabaseCreation\nclass Plain(DatabaseCreation):\n    def _quote_name(self, name):\n        return name\n';
    assert.deepStrictEqual(errorsIn({ 'db/base.py': BASE, 'db/pg.py': PG, 'db/plain.py': plain }), ['db/base.py:3', 'db/pg.py:17']);
  });

  it('POSITIVE CONTROL: the method is inherited from a base the repo does not hold', () => {
    const ext = BASE.replace('class BaseDatabaseCreation:\n    def _execute_create_test_db(self, cursor, parameters, keepdb=False):\n        cursor.execute("CREATE DATABASE %(dbname)s" % parameters)\n', 'from thirdparty import Creation\nclass BaseDatabaseCreation(Creation):\n    pass\n');
    const other = 'class Unrelated:\n    def _execute_create_test_db(self, cursor, parameters, keepdb=False):\n        return None\n';
    assert.deepStrictEqual(errorsIn({ 'db/base.py': ext, 'db/other.py': other }), ['db/base.py:14']);
  });

  it('mixed: the DROP over the quoted dict is silent; `CREATE DATABASE %(dbname)s %(suffix)s` over a PARAMETER (base/creation.py:215) stays a residual', () => {
    const create = BASE.replace('"CREATE DATABASE %(dbname)s" % parameters', '"CREATE DATABASE %(dbname)s %(suffix)s" % parameters');
    assert.deepStrictEqual(errorsIn({ 'db/base.py': create }), ['db/base.py:3']);
  });
});
