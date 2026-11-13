'use strict';
// RULES-SECURITY item 7: the SQL rule uses the one test-path definition and
// sees the string-concatenation form with request data.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const DataIntegrityModule = require('../src/modules/data-integrity');

function sql(files) {
  const root = makeTempDir('gt-di-sql-');
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const checks = [];
    new DataIntegrityModule()._checkSqlInjection(root, { addCheck(n, p, m) { checks.push({ n, p, ...m }); } });
    return checks.filter((c) => !c.p).map((c) => c.n);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const TEMPLATE = 'db.query(`SELECT * FROM users WHERE id = ${id}`);\n';

describe('data:sql-injection scans real code whose path merely contains "test"', () => {
  it('RED-BEFORE: src/latest/, attestation/ and contest/ were skipped', () => {
    for (const rel of ['src/latest/db.js', 'src/attestation/db.js', 'src/contest/db.js']) {
      assert.strictEqual(sql({ [rel]: TEMPLATE }).length, 1, rel);
    }
  });
  it('CONTROL: a real test tree is still skipped', () => {
    assert.strictEqual(sql({ 'tests/db.js': TEMPLATE, 'src/__tests__/db.js': TEMPLATE, 'src/db.test.js': TEMPLATE }).length, 0);
  });
});

describe('data:sql-injection sees "..." + request data', () => {
  it('RED-BEFORE: direct concatenation inside query() fires', () => {
    const f = sql({ 'src/api.js': 'db.query("SELECT * FROM users WHERE id = " + req.params.id, cb);\n' });
    assert.strictEqual(f.length, 1);
  });
  it('a variable holding the concatenated SQL that reaches query() fires', () => {
    const body = 'const id = req.query.id;\nconst q = "DELETE FROM t WHERE id = " + id;\ndb.execute(q);\n';
    assert.strictEqual(sql({ 'src/api.js': body }).length, 1);
  });
  it('CONTROL: a parameterised query stays quiet', () => {
    assert.strictEqual(sql({ 'src/api.js': 'db.query("SELECT * FROM users WHERE id = ?", [req.params.id], cb);\n' }).length, 0);
    assert.strictEqual(sql({ 'src/api.js': 'db.query("SELECT * FROM users WHERE id = $1", [req.params.id]);\n' }).length, 0);
  });
  it('CONTROL: concatenation of NON-request values, a number cast and an escape stay quiet', () => {
    assert.strictEqual(sql({ 'src/api.js': 'db.query("SELECT * FROM " + TABLE + " LIMIT 10");\n' }).length, 0);
    assert.strictEqual(sql({ 'src/api.js': 'db.query("SELECT * FROM t WHERE id = " + Number(req.params.id));\n' }).length, 0);
    assert.strictEqual(sql({ 'src/api.js': 'db.query("SELECT * FROM t WHERE n = " + db.escape(req.query.n));\n' }).length, 0);
  });
  it('CONTROL: a quoted or commented sample is not code', () => {
    assert.strictEqual(sql({ 'src/api.js': '// db.query("SELECT * FROM t WHERE id = " + req.params.id)\nconst doc = \'db.query("SELECT 1 WHERE id=" + req.params.id)\';\n' }).length, 0);
  });
});
