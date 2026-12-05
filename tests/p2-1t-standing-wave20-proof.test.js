'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const PythonModule = require('../src/modules/python');

const ROOT = path.resolve(__dirname, '..');
const STANDING_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_STANDING_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1t-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1t-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');

function normSlug(u) {
  return String(u || '')
    .toLowerCase()
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

async function scanPythonSnippet(code) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w20-py-'));
  try {
    fs.writeFileSync(path.join(tmp, 'app.py'), code);
    const mod = new PythonModule();
    const res = new TestResult('python');
    await mod.run(res, new GateTestConfig(tmp));
    return res.checks.filter((c) => !c.passed && String(c.name || '').startsWith('python:sql-concat'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe('P2.1t Wave 20 standing proof (python:sql-concat + placeholder-join & DataFrame.query FP fixes)', () => {
  it('promotes python:sql-concat to proven with WLB >= 0.95 and synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(STANDING_PATH, 'utf8');
    const libRaw = fs.readFileSync(LIB_STANDING_PATH, 'utf8');
    assert.equal(webRaw, libRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');

    const standing = JSON.parse(webRaw);
    const entry = standing.rules.find((r) => r.ruleId === 'python:sql-concat');
    assert.ok(entry, 'missing standing entry for python:sql-concat');
    assert.equal(entry.standing, 'proven');
    assert.equal(entry.controlPair, true);
    assert.ok(entry.n >= 73, `expected n >= 73 (got ${entry.n})`);
    assert.ok(entry.lowerBound >= 0.95, `expected WLB >= 0.95 (got ${entry.lowerBound})`);
    assert.equal(entry.fp, 0);
  });

  it('has zero overlap with holdout/list.json and enforces <= 2 TP per repo', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const holdoutDoc = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
    const holdoutSet = new Set((holdoutDoc.repos || holdoutDoc).map((r) => normSlug(r.url || r.repo || r)));

    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, ['python:sql-concat']);

    const perRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      assert.ok(!holdoutSet.has(normSlug(v.repo)), `holdout overlap: ${v.repo}`);
      const next = (perRepo.get(v.repo) || 0) + 1;
      assert.ok(next <= 2, `per-repo cap exceeded for ${v.repo}`);
      perRepo.set(v.repo, next);
    }

    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 60);
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `pinned 40-hex SHA required for ${r.slug}`);
      assert.ok(!holdoutSet.has(normSlug(r.url || r.slug)), `proof holdout overlap: ${r.slug}`);
    }
  });

  it('exempts dynamic DB-API placeholder joins and non-SQL DataFrame.query while still flagging SQLi', async () => {
    const safeHits = await scanPythonSnippet([
      'def safe_queries(cursor, df, ids, layer_name):',
      '    cursor.execute("SELECT id FROM objects WHERE id IN ({})".format(",".join("?" * len(ids))), ids)',
      '    ph = ",".join(["%s"] * len(ids))',
      '    cursor.execute(f"DELETE FROM metrics WHERE id NOT IN ({ph})", tuple(ids))',
      '    cursor.execute(f"SELECT \'{{ok}}\' FROM metrics WHERE id IN ({ph})", tuple(ids))',
      '    return df.query("Name == \\"{}\\"".format(layer_name))',
    ].join('\n'));
    assert.equal(safeHits.length, 0, 'placeholder joins and non-SQL DataFrame.query must stay quiet');

    const unsafeHits = await scanPythonSnippet([
      'def unsafe_queries(cursor, db, ids, role, uid, d, user_input, user_list):',
      '    ph = ",".join("?" * len(ids))',
      '    cursor.execute(f"SELECT * FROM users WHERE id IN ({ph}) AND role = \'{role}\'", tuple(ids))',
      '    db.query(f"SELECT * FROM users WHERE id = {uid}")',
      '    cursor.execute("SELECT * FROM users WHERE id IN ({})".format(ph) + " AND role = \'" + role + "\'", tuple(ids))',
      '    cursor.execute("SELECT * FROM users WHERE id IN ({}) AND role = \'%s\'".format(ph) % role)',
      '    cursor.execute("SELECT * FROM users WHERE id IN ({})".format(",".join(["?"] * len(ids)).join(user_list)))',
      '    cursor.execute("SELECT * FROM users WHERE id IN ({})".format(",".join(["?" for _ in ids] + [user_input])))',
      '    cursor.execute("SELECT * FROM users WHERE id IN ({})".format(",".join(["?"] * 1 if False else user_list)))',
      '    cursor.execute(f"SELECT * FROM users WHERE id IN ({ph}) AND x = \'{d.get(user_input, {})}\'", ids)',
      'def unsafe_join_concat(cursor, ids, user_input):',
      '    ph = ",".join("?" for _ in ids) + " OR name = \'" + str(user_input)',
      '    cursor.execute(f"SELECT * FROM users WHERE id IN ({ph})", ids)',
    ].join('\n'));
    assert.equal(unsafeHits.length, 9, 'all 9 SQLi variants (mixed f-string, .query, trailing +/% after .format, chained .join, listcomp/ternary inside .join, nested-brace f-string, and concatenated placeholder-join var) must fire');
  });
});
