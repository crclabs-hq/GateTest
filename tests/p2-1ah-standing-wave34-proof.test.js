'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SqlMigrationsModule = require('../src/modules/sql-migrations');
const RedosModule = require('../src/modules/redos');
const { diffConfig } = require('./helpers/migration-diff');

const ROOT = path.join(__dirname, '..');
const readJson = (...p) => JSON.parse(fs.readFileSync(path.join(ROOT, ...p), 'utf8'));
const PROMOTED = ['sql:add-notnull-no-default', 'sql:drop-column', 'sql:drop-table'];
const normSlug = (s) => String(s || '').trim().toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');

async function runMod(Mod, files, cfgOf) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w34-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body, 'utf8');
    }
    const res = { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
    await new Mod().run(res, cfgOf(dir));
    return res.checks.filter((c) => c.passed === false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('P2.1ah Wave 34 — SQL standing promotion & SQL/ReDoS FP fixes', () => {
  it('promotes sql:add-notnull-no-default, sql:drop-column, sql:drop-table to proven with WLB >= 0.95 and synced ledgers', () => {
    const webRaw = fs.readFileSync(path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json'), 'utf8');
    assert.equal(fs.readFileSync(path.join(ROOT, 'lib', 'rule-standing.json'), 'utf8'), webRaw);
    const ledger = JSON.parse(webRaw);
    for (const ruleId of PROMOTED) {
      const e = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true && e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05, ruleId);
    }
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), negative controls >= 10, and 40-hex SHAs', () => {
    const vDoc = readJson('reliability-corpus', 'verdicts', 'p2-1ah-real-world-oss-2026-12-05.json');
    const pDoc = readJson('docs', 'proofs', 'p2-1ah-real-world-oss-2026-12-05.json');
    const blocked = new Set([...(readJson('reliability-corpus', 'holdout', 'list.json').repos || []), ...(readJson('reliability-corpus', 'real-world.json').repos || [])].map((r) => normSlug(r.url || r.repo || r.name || r)));
    assert.equal(vDoc.schemaVersion, 2);
    assert.deepEqual(vDoc.apply, PROMOTED);
    assert.ok(pDoc.negativeControls.cleanRepos >= 10 && pDoc.negativeControls.falseBlocks === 0);
    const tp = new Map();
    for (const v of vDoc.verdicts) {
      const slug = normSlug(v.repo);
      assert.ok(!blocked.has(slug), `overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const n = (tp.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(n <= 2, `cap exceeded: ${v.rule} @ ${v.repo}`);
        tp.set(`${v.rule}\0${slug}`, n);
      }
    }
    assert.ok(Array.isArray(pDoc.repositories) && pDoc.repositories.length >= 100);
    for (const r of pDoc.repositories) assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !blocked.has(normSlug(r.url || r.slug)), r.slug);
  });

  it('SQL & ReDoS FP fixes stay quiet on safe idioms while flagging real destructive DDL and ReDoS', async () => {
    const sqlSafe = await runMod(SqlMigrationsModule, {
      'migrations/001.down.sql': 'DROP TABLE users;\nALTER TABLE orders DROP COLUMN note;\n',
      'migrations/rollback_002.sql': 'ALTER TABLE orders DROP COLUMN legacy;\n',
      'db/migration/U2__undo.sql': 'DROP TABLE audit;\n',
      'migrations/003_goose.sql': '-- +goose Up\nCREATE TABLE scratch (id int); DROP TABLE scratch;\nDROP TABLE IF EXISTS w_tmp; CREATE TEMP TABLE w_tmp (id int); DROP TABLE w_tmp;\n-- +goose Down\nDROP TABLE prod;\n',
      'migrations/004_pg.sql': 'CREATE TABLE t_p (id int); INSERT INTO t_p SELECT id FROM t; ALTER TABLE t RENAME TO t_legacy; ALTER TABLE t_p RENAME TO t; DROP TABLE t_legacy;\nALTER TABLE t ADD COLUMN s uuid NOT NULL GENERATED ALWAYS AS (p) STORED;\nALTER TABLE t ADD CONSTRAINT c CHECK (a IS NOT NULL) NOT VALID; ALTER TABLE t VALIDATE CONSTRAINT c; ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    }, diffConfig);
    assert.equal(sqlSafe.filter((c) => c.severity === 'error').length, 0);
    const sqlUnsafe = await runMod(SqlMigrationsModule, {
      'migrations/005_fwd.sql': 'DROP TABLE orders;\nALTER TABLE users DROP COLUMN legacy;\nALTER TABLE users ADD COLUMN code text NOT NULL;\nALTER TABLE users ADD CONSTRAINT c2 CHECK (a IS NOT NULL OR b IS NOT NULL) NOT VALID; ALTER TABLE users VALIDATE CONSTRAINT c2; ALTER TABLE users ALTER COLUMN a SET NOT NULL;\n',
    }, diffConfig);
    assert.equal(sqlUnsafe.filter((c) => c.severity === 'error').length, 4);
    const redosHits = await runMod(RedosModule, {
      'src/app.js': 'const ok1 = s.replace(/\\{ *([\\w_]+) *\\}/g, f);\nconst ok2 = new RegExp(escapeRegExp(req.query.q), "i");\nconst ok3 = new RegExp(`^${escapeRegExp(req.query.q)}$`);\nconst bad1 = /([a-z]+)+$/;\nconst bad2 = new RegExp(req.query.q, "i");\nconst bad3 = new RegExp(escapeRegExp(prefix) + req.query.pattern, "i");\nconst bad4 = new RegExp(`${escapeRegExp(a)}.*${req.query.q}`);\n',
    }, (projectRoot) => ({ projectRoot }));
    assert.deepEqual(redosHits.map((c) => c.line), [4, 5, 6, 7]);
  });

  it('catches all 3 audit bypasses: non-top-level/rolled-back tempTables, partial escapeRegExp, and NOT col IS NOT NULL', async () => {
    const sqlBypasses = await runMod(SqlMigrationsModule, {
      'migrations/006_fn_temp.sql': 'DROP TABLE IF EXISTS orders;\nCREATE FUNCTION f() RETURNS void AS $$ CREATE TEMP TABLE orders (id int); $$ LANGUAGE plpgsql;\n',
      'migrations/007_rb_temp.sql': 'BEGIN;\nCREATE TEMP TABLE invoices (id int);\nROLLBACK;\nDROP TABLE IF EXISTS invoices;\n',
      'migrations/008_schema_temp.sql': 'DROP TABLE IF EXISTS public.accounts;\nCREATE TEMP TABLE accounts (id int);\n',
      'migrations/009_not_nn.sql': 'ALTER TABLE users ADD CONSTRAINT c3 CHECK (NOT a IS NOT NULL) NOT VALID; ALTER TABLE users VALIDATE CONSTRAINT c3; ALTER TABLE users ALTER COLUMN a SET NOT NULL;\nALTER TABLE users ADD CONSTRAINT c4 CHECK (NOT (b IS NOT NULL)) NOT VALID; ALTER TABLE users VALIDATE CONSTRAINT c4; ALTER TABLE users ALTER COLUMN b SET NOT NULL;\n',
    }, diffConfig);
    assert.deepEqual(sqlBypasses.filter((c) => c.severity === 'error').map((c) => c.name.split(':').slice(0, 2).join(':')).sort(), [
      'sql:drop-table', 'sql:drop-table', 'sql:drop-table', 'sql:set-notnull', 'sql:set-notnull',
    ]);
  });
});
