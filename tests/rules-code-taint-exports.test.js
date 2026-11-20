'use strict';
// Item 6: crossFileTaint sees CommonJS property exports, not only `module.exports = { f }` and ES exports.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const CrossFileTaint = require('../src/modules/cross-file-taint.js');

async function crossFileSinks(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-taint-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    for (const [name, src] of Object.entries(files)) fs.writeFileSync(path.join(root, 'src', name), src);
    const checks = [];
    await new CrossFileTaint().run({ addCheck(rule, passed, meta = {}) { checks.push({ rule, passed, ...meta }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.rule.startsWith('cross-file-taint:sink:')).map((c) => `${c.file}:${c.sink}`).sort();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const CALLER = `const { runQuery } = require('./db');
app.get('/u', async (req, res) => {
  const rows = await runQuery(req.query.name);
  res.json(rows);
});
`;

const helper = (exportForm) => `const pool = require('./pool');
${exportForm}
`;

const BODY = 'return pool.query("SELECT * FROM users WHERE name = \'" + name + "\'");';

describe('crossFileTaint CommonJS property exports (item 6)', () => {
  it('module.exports = { runQuery } is caught (baseline)', async () => {
    const db = helper(`function runQuery(name) {\n  ${BODY}\n}\nmodule.exports = { runQuery };`);
    assert.deepStrictEqual(await crossFileSinks({ 'db.js': db, 'app.js': CALLER }), ['src/db.js:sql-query']);
  });

  for (const [label, exportForm] of [
    ['exports.x = function', `exports.runQuery = function (name) {\n  ${BODY}\n};`],
    ['module.exports.x = function', `module.exports.runQuery = function (name) {\n  ${BODY}\n};`],
    ['exports.x = async arrow', `exports.runQuery = async (name) => {\n  ${BODY}\n};`],
    ['exports.x = arrow expression', 'exports.runQuery = (name) => pool.query("SELECT * FROM users WHERE name = \'" + name + "\'");'],
    ['exports.x = local alias', `function lookup(name) {\n  ${BODY}\n}\nexports.runQuery = lookup;`],
  ]) {
    it(`is caught for ${label}`, async () => {
      assert.deepStrictEqual(await crossFileSinks({ 'db.js': helper(exportForm), 'app.js': CALLER }), ['src/db.js:sql-query']);
    });
  }

  it('stays quiet when the parameter is bound, not spliced', async () => {
    const safe = helper('exports.runQuery = function (name) {\n  return pool.query("SELECT * FROM users WHERE name = $1", [name]);\n};');
    assert.deepStrictEqual(await crossFileSinks({ 'db.js': safe, 'app.js': CALLER }), []);
  });

  it('stays quiet when the caller passes a constant', async () => {
    const db = helper(`exports.runQuery = function (name) {\n  ${BODY}\n};`);
    const caller = CALLER.replace('req.query.name', '"admin"');
    assert.deepStrictEqual(await crossFileSinks({ 'db.js': db, 'app.js': caller }), []);
  });

  it('an expression-bodied arrow does not swallow the next function', async () => {
    const db = helper('exports.fine = (name) => name.trim();\nexports.runQuery = function (other) {\n  return other;\n};');
    assert.deepStrictEqual(await crossFileSinks({ 'db.js': db, 'app.js': CALLER }), []);
  });
});
