'use strict';
// Folds `any` / `interface{}` parameters into security:go-sql-param-format (the one advisory rule).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { analyzeGoSource } = require('../src/core/go-ast-prover');

const rules = (params, body) => analyzeGoSource(
  `package x\nimport ("database/sql"; "fmt")\nfunc Get(db *sql.DB, ${params}) {\n${body}\n}\n`, 'x.go',
).findings.map((f) => `${f.rule}:${f.standing || f.severity}`);
const ADV = ['security:go-sql-param-format:ADVISORY'];

describe('go-sql-param-format covers any / interface{} parameters', () => {
  it('FIRES: %v and %d with an any param, %v with interface{}', () => {
    assert.deepEqual(rules('x any', '  db.Query(fmt.Sprintf("SELECT * FROM t WHERE id = %v", x))'), ADV);
    assert.deepEqual(rules('x any', '  db.Exec(fmt.Sprintf("DELETE FROM t WHERE id = %d", x))'), ADV);
    assert.deepEqual(rules('x interface{}', '  db.Query(fmt.Sprintf("SELECT * FROM t WHERE id = %v", x))'), ADV);
  });
  it('FIRES: grouped any params and a query variable', () => {
    assert.deepEqual(rules('a, x any', '  q := fmt.Sprintf("SELECT 1 WHERE n = \'%s\'", x)\n  db.Query(q)'), ADV);
  });
  it('FIRES: concatenation keeps the parameter, and quoted %s shapes are not names', () => {
    assert.deepEqual(rules('p string', '  p = p + "x"\n  db.Query(fmt.Sprintf("SELECT %s", p))'), ADV);
    assert.deepEqual(rules('p string', '  db.Query(fmt.Sprintf("SELECT \'%s.foo\'", p))'), ADV);
    assert.deepEqual(rules('p string', '  db.Query(fmt.Sprintf("SELECT `\'%s\'`", p))'), ADV);
  });
  it('QUIET: int params, len(), constants, placeholders, non-open types', () => {
    assert.deepEqual(rules('id int', '  db.Query(fmt.Sprintf("SELECT %d", id))'), []);
    assert.deepEqual(rules('xs []int', '  db.Query(fmt.Sprintf("SELECT %d", len(xs)))'), []);
    assert.deepEqual(rules('x any', '  db.Query(fmt.Sprintf("SELECT 1"))'), []);
    assert.deepEqual(rules('x any', '  db.Query("SELECT * FROM t WHERE id = ?", x)'), []);
    assert.deepEqual(rules('x any', '  db.Query("SELECT * FROM t WHERE id = $1", x)'), []);
    assert.deepEqual(rules('x []any', '  db.Query(fmt.Sprintf("SELECT %v", len(x)))'), []);
  });
  it('QUIET: a verb in NAME position only (FROM %s, backtick identifier, setval sequence)', () => {
    assert.deepEqual(rules('t string', '  db.Query(fmt.Sprintf("SELECT 1 FROM %s WHERE id = ?", t), 1)'), []);
    assert.deepEqual(rules('t any', '  db.Exec(fmt.Sprintf("DROP TABLE `%s`", t))'), []);
    assert.deepEqual(rules('t string', '  db.Exec(fmt.Sprintf("ALTER TABLE `new_%s_new` RENAME TO `%s`", t, t))'), []);
    assert.deepEqual(rules('t string', '  db.Exec(fmt.Sprintf("SELECT setval(\'%s\', 1)", t))'), []);
  });
  it('QUIET: a derived name (concatenated from a param) used only in name position; FIRES when a value verb joins it', () => {
    assert.deepEqual(rules('b any, t string', '  tmp := "tmp_" + t\n  db.Exec(fmt.Sprintf("ALTER TABLE `%s` RENAME TO `%s`", tmp, t))'), []);
    assert.deepEqual(rules('b any, t string', '  tmp := "tmp_" + t\n  db.Exec(fmt.Sprintf("DELETE FROM `%s` WHERE n = \'%s\'", tmp, t))'), ADV);
  });
  it('FIRES: a value verb beside a name verb, a quoted value after a backtick column, a literal qualifier', () => {
    assert.deepEqual(rules('t, n string', '  db.Query(fmt.Sprintf("SELECT 1 FROM %s WHERE n = \'%s\'", t, n))'), ADV);
    assert.deepEqual(rules('n string', '  db.Query(fmt.Sprintf("SELECT 1 FROM t WHERE `c` = \'%s\'", n))'), ADV);
    assert.deepEqual(rules('n string', '  db.Query(fmt.Sprintf("SELECT 1 FROM t WHERE c = \'%s\'", n))'), ADV);
  });
  it('FIRES: the clause after a quoted name is not a name (gitea dropTableColumns); QUIET: the same name alone', () => {
    assert.deepEqual(rules('t, cols string', '  db.Exec(fmt.Sprintf("ALTER TABLE `%s` %s", t, cols))'), ADV);
    assert.deepEqual(rules('t, cols string', '  db.Exec(fmt.Sprintf("ALTER TABLE %s %s", t, cols))'), ADV);
    assert.deepEqual(rules('t string', '  db.Exec(fmt.Sprintf("ALTER TABLE `%s` ADD c int", t))'), []);
  });
  it('raw-string formats: "%s" is a value after = / VALUES (, a name after FROM or before .col', () => {
    const raw = (fmtText, args = 'p') => rules('p string', '  db.Query(fmt.Sprintf(`' + fmtText + '`, ' + args + '))');
    assert.deepEqual(raw('SELECT 1 FROM t WHERE a="%s"'), ADV);
    assert.deepEqual(raw('INSERT INTO t VALUES ("%s")'), ADV);
    assert.deepEqual(raw('SELECT 1 FROM t WHERE a <> "%s"'), ADV);
    assert.deepEqual(raw('SELECT 1 WHERE a IN ("%s")'), ADV);
    assert.deepEqual(raw('SELECT 1 FROM "%s"'), []);
    assert.deepEqual(raw('SELECT "%s".col FROM t'), []);
    assert.deepEqual(raw('SELECT 1 FROM t JOIN "%s" ON 1'), []);
    assert.deepEqual(raw('SELECT t."%s" FROM t'), []);
  });
  it('known FP shape (documented): a string param allow-listed by switch before use still reports advisory', () => {
    assert.deepEqual(rules('c string', '  switch c {\n  case "id":\n  default:\n    return\n  }\n  db.Query(fmt.Sprintf("SELECT * FROM t ORDER BY %s", c))'), ADV);
  });
});
