// =============================================================================
// python:sql-concat — a placeholder is not a concatenation, a quoted identifier
// is not input (control pair, 2026-10-21)
// =============================================================================
// django/django @b3f4d83, `--suite full`, 11 blocking python:sql-concat. The
// lines below are copied from it. The rule matched any `%` between a query's
// opening quote and the end of the line, so it read:
//   - the `%s` placeholder of a parameterised call as string formatting
//       cursor.execute("SELECT 1 FROM pg_extension WHERE extname = %s", ["postgis"])
//       (django/contrib/gis/db/backends/postgis/base.py:116)
//   - a `%` operand that had already been through the backend's identifier
//     quoter as an injection
//       table = connection.ops.quote_name(self._table)
//       cursor.execute("DELETE FROM %s" % table)
//       (django/core/cache/backends/db.py:302; :136 is the same with a
//        module-local `quote_name = connection.ops.quote_name` alias)
//       cursor.execute("DESCRIBE %s" % self.connection.ops.quote_name(table_name))
//       (django/contrib/gis/db/backends/mysql/introspection.py:17)
// Identifiers cannot be bound as parameters, so quoting them is the
// sanctioned form. Every other shape — a name nobody quoted, `+`, an
// f-string, `.format`, an assignment that is not the quoter — still fires.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PythonModule = require('../src/modules/python');

describe('python:sql-concat — placeholders and quoted identifiers', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-py-sqlc-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function lines(source) {
    fs.mkdirSync(path.join(tmp, 'app'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'app/db.py'), source);
    const checks = [];
    const result = { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
    await new PythonModule().run(result, { projectRoot: tmp });
    return checks
      .filter((c) => !c.passed && c.severity === 'error' && c.name.startsWith('python:sql-concat:'))
      .map((c) => c.line);
  }

  it('quiet: %s is a bound placeholder (postgis/base.py:116)', async () => {
    assert.deepStrictEqual(await lines([
      'def check(self):',
      '    with self.cursor() as cursor:',
      '        cursor.execute("SELECT 1 FROM pg_extension WHERE extname = %s", ["postgis"])',
      '',
    ].join('\n')), []);
  });

  it('quiet: the operand is a variable assigned from quote_name (cache/backends/db.py:136, :302)', async () => {
    assert.deepStrictEqual(await lines([
      'def clear(self):',
      '    db = router.db_for_write(self.cache_model_class)',
      '    connection = connections[db]',
      '    table = connection.ops.quote_name(self._table)',
      '    with connection.cursor() as cursor:',
      '        cursor.execute("DELETE FROM %s" % table)',
      '',
      'def _cull(self, db, cursor, now, num):',
      '    quote_name = connection.ops.quote_name',
      '    table = quote_name(self._table)',
      '    cursor.execute("SELECT COUNT(*) FROM %s" % table)',
      '',
    ].join('\n')), []);
  });

  it('quiet: quote_name called inline (gis mysql/introspection.py:17)', async () => {
    assert.deepStrictEqual(await lines([
      'def f(self, cursor, table_name):',
      '    cursor.execute("DESCRIBE %s" % self.connection.ops.quote_name(table_name))',
      '',
    ].join('\n')), []);
  });

  it('still fires: an unquoted name, a name assigned from input, a mixed tuple', async () => {
    assert.deepStrictEqual(await lines([
      'def a(self, cursor, table):',                                   // 1
      '    cursor.execute("DELETE FROM %s" % table)',                  // 2  parameter, never quoted
      'def b(self, cursor, request):',                                 // 3
      '    table = request.GET["t"]',                                  // 4
      '    cursor.execute("DELETE FROM %s" % table)',                  // 5
      'def c(self, cursor, request, connection):',                     // 6
      '    table = connection.ops.quote_name(request.GET["t"])',       // 7
      '    table = request.GET["t"]',                                  // 8
      '    cursor.execute("DELETE FROM %s" % table)',                  // 9  nearest assignment wins
      'def d(self, cursor, name, connection):',                        // 10
      '    q = connection.ops.quote_name(name)',                       // 11
      '    cursor.execute("DELETE FROM %s WHERE n = %s" % (q, name))', // 12 name unquoted
      '',
    ].join('\n')), [2, 5, 9, 12]);
  });

  it('still fires: a real concatenation, .format and `%` beside a quoted name from another function', async () => {
    assert.deepStrictEqual(await lines([
      'def a(self, cursor, pk):',                                      // 1
      '    cursor.execute("SELECT * FROM t WHERE id = \'" + pk + "\'")', // 2
      'def b(self, cursor, pk):',                                      // 3
      '    cursor.execute("SELECT * FROM t WHERE id = {}".format(pk))', // 4
      'def c(self, connection):',                                      // 5
      '    table = connection.ops.quote_name("t")',                    // 6
      'def d(self, cursor, table):',                                   // 7
      '    cursor.execute("DELETE FROM %s" % table)',                  // 8  `table` here is d\'s parameter
      '',
    ].join('\n')), [2, 4, 8]);
  });
  // Review of #6803 (independent, 2026-10-22): the proof judged the FIRST call
  // on the line and the whole line was then cleared; and it saw only a plain
  // `name =` binding. Each probe below fired on the base and went quiet.
  it('still fires: a second call on the same line is judged on its own (every call, not the first)', async () => {
    assert.deepStrictEqual(await lines([
      'def a(self, cur, request, connection):',                                                                            // 1
      '    table = connection.ops.quote_name("t")',                                                                         // 2
      '    cur.execute("DELETE FROM %s" % table); cur.execute("DELETE FROM %s" % request.args["t"])',                       // 3
      'def b(self, cur, request):',                                                                                         // 4
      '    cur.execute("SELECT %s", [1]); cur.execute("SELECT " + request.args["t"])',                                      // 5
      'def c(self, cur, request, connection):',                                                                             // 6
      '    cur.execute("SELECT %s", [1]); cur.execute(f"SELECT {request.args}")',                                           // 7 a call we cannot judge
      '',
    ].join('\n')), [3, 5, 7]);
  });

  it('quiet control: two calls on one line that are each bound or quoted', async () => {
    assert.deepStrictEqual(await lines([
      'def a(self, cur, connection):',
      '    table = connection.ops.quote_name("t")',
      '    cur.execute("DELETE FROM %s" % table); cur.execute("SELECT %s", [1])',
      '    cur.execute("SELECT %s", [1])  # the query (slow one)',
      '',
    ].join('\n')), []);
  });

  it('still fires: the quoted name was later rebound by any form', async () => {
    assert.deepStrictEqual(await lines([
      'def a(self, cur, request, connection):',                          // 1
      '    table = connection.ops.quote_name("t")',                       // 2
      '    table += request.args["t"]',                                   // 3  augmented
      '    cur.execute("DELETE FROM %s" % table)',                        // 4
      'def b(self, cur, request, connection):',                          // 5
      '    table = connection.ops.quote_name("t")',                       // 6
      '    for table in request.args:',                                   // 7  loop target
      '        cur.execute("DELETE FROM %s" % table)',                    // 8
      'def c(self, cur, request, connection):',                          // 9
      '    table = connection.ops.quote_name("t")',                       // 10
      '    table, other = request.args["t"], 1',                          // 11 tuple
      '    cur.execute("DELETE FROM %s" % table)',                        // 12
      'def d(self, cur, request, connection):',                          // 13
      '    table = connection.ops.quote_name("t")',                       // 14
      '    with request.open() as table:',                                // 15 with ... as
      '        cur.execute("DELETE FROM %s" % table)',                    // 16
      'def e(self, cur, request, connection):',                          // 17
      '    table = connection.ops.quote_name("t")',                       // 18
      '    if (table := request.args["t"]):',                             // 19 walrus
      '        cur.execute("DELETE FROM %s" % table)',                    // 20
      'def f(self, cur, request, connection):',                          // 21
      '    cur.execute("DELETE FROM %s" % table)',                        // 22 use BEFORE the only binding
      '    table = connection.ops.quote_name("t")',                       // 23
      '',
    ].join('\n')), [4, 8, 12, 16, 20, 22]);
  });

  it('quiet control: the only binding is the quoter call, with a trailing comment', async () => {
    assert.deepStrictEqual(await lines([
      'def a(self, cur, connection, other):',
      '    table = connection.ops.quote_name(other)  # identifier, quoted',
      '    n = 3',
      '    cur.execute("DELETE FROM %s" % table)',
      '',
    ].join('\n')), []);
  });
});
