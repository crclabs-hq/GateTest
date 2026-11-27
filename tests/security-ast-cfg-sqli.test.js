'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const SecurityModule = require('../src/modules/security');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

async function runSqlCheck(projectRoot) {
  const mod = new SecurityModule();
  mod._openCaches();
  const result = makeResult();
  try {
    mod._checkSqlInjectionPatterns(projectRoot, result);
  } finally {
    mod._closeCaches();
  }
  return result;
}

describe('SecurityModule — AST CFG intra/inter-procedural SQLi dataflow (ParseIndex)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sec-cfg-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('POSITIVE: catches inter-procedural helper SQLi and multi-line += accumulation beyond 15-line window', async () => {
    write(tmp, 'src/helper-sqli.js', [
      'function buildUserLookup(id) {',
      '  return "SELECT id, email FROM users WHERE id = \'" + id + "\'";',
      '}',
      'async function getUser(req, res, db) {',
      '  const { id } = req.params;',
      '  const query = buildUserLookup(id);',
      '  return db.query(query);',
      '}',
      'module.exports = { getUser };',
    ].join('\n'));

    write(tmp, 'src/accum-sqli.js', [
      'async function searchOrders(req, res, db) {',
      '  const owner = req.query.owner;',
      '  let sql = "SELECT id, total FROM orders WHERE status = \'open\'";',
      '  sql += " AND owner = \'" + owner + "\'";',
      '  // 18 lines of business logic separating query construction from execution',
      '  const a = 1; const b = 2; const c = 3;',
      '  const d = 4; const e = 5; const f = 6;',
      '  const g = 7; const h = 8; const i = 9;',
      '  const j = 10; const k = 11; const l = 12;',
      '  const m = 13; const n = 14; const o = 15;',
      '  const p = 16; const q = 17; const r = 18;',
      '  const s = 19; const t = 20; const u = 21;',
      '  const v = 22; const w = 23; const x = 24;',
      '  return db.query(sql);',
      '}',
      'module.exports = { searchOrders };',
    ].join('\n'));

    const r = await runSqlCheck(tmp);
    const hits = r.checks.filter((c) => !c.passed && c.name.startsWith('security:sql-injection:'));
    assert.ok(hits.some((h) => h.file === 'src/helper-sqli.js'), `expected helper-sqli finding, got ${JSON.stringify(hits)}`);
    assert.ok(hits.some((h) => h.file === 'src/accum-sqli.js'), `expected accum-sqli finding, got ${JSON.stringify(hits)}`);
  });

  it('NEGATIVE: parameterized queries, tagged SQL templates, and CFG regex-guarded numeric IDs stay quiet', async () => {
    write(tmp, 'src/safe-sql.js', [
      'async function safeParam(req, res, db) {',
      '  const { id } = req.params;',
      '  return db.query("SELECT * FROM users WHERE id = $1", [id]);',
      '}',
      'async function safeGuarded(req, res, db) {',
      '  const id = req.params.id;',
      '  if (!/^\\d+$/.test(id)) return res.status(400).end();',
      '  const n = Number(id);',
      '  return db.query(`SELECT * FROM users WHERE id = ${n}`);',
      '}',
      'module.exports = { safeParam, safeGuarded };',
    ].join('\n'));

    const r = await runSqlCheck(tmp);
    const hits = r.checks.filter((c) => !c.passed && c.name.startsWith('security:sql-injection:'));
    assert.equal(hits.length, 0, `unexpected SQLi finding: ${JSON.stringify(hits)}`);
  });
});
