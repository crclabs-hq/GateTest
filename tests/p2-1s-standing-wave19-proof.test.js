'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const JavaModule = require('../src/modules/java');

const ROOT = path.resolve(__dirname, '..');
const STANDING_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_STANDING_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1s-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1s-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');

function normSlug(u) {
  return String(u || '')
    .toLowerCase()
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

async function scanJavaSnippet(code) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w19-java-'));
  try {
    fs.writeFileSync(path.join(tmp, 'Repo.java'), code);
    const mod = new JavaModule();
    const res = new TestResult('java');
    await mod.run(res, new GateTestConfig(tmp));
    return res.checks.filter((c) => !c.passed && String(c.name || '').startsWith('java:sql-concat'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe('P2.1s Wave 19 standing proof (java:sql-concat + multiline constant concat FP fix)', () => {
  it('promotes java:sql-concat to proven with WLB >= 0.95 and synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(STANDING_PATH, 'utf8');
    const libRaw = fs.readFileSync(LIB_STANDING_PATH, 'utf8');
    assert.equal(webRaw, libRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');

    const standing = JSON.parse(webRaw);
    const entry = standing.rules.find((r) => r.ruleId === 'java:sql-concat');
    assert.ok(entry, 'missing standing entry for java:sql-concat');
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
    assert.deepEqual(verdictsDoc.apply, ['java:sql-concat']);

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

  it('exempts multiline compile-time constant string concatenations while still flagging variable SQL concat', async () => {
    const safeHits = await scanJavaSnippet([
      'class Repo {',
      '  static final String USERS_TABLE = "users";',
      '  void query(java.sql.Statement stmt) throws Exception {',
      '    stmt.executeQuery("SELECT firstname, lastname " +',
      '      "FROM faults GROUP BY firstname, lastname");',
      '    stmt.executeUpdate("INSERT INTO audit_log(kind) " +',
      '      "VALUES (\'boot\')", java.sql.Statement.RETURN_GENERATED_KEYS);',
      '    stmt.executeQuery("SELECT id FROM " +',
      '      USERS_TABLE);',
      '  }',
      '}',
    ].join('\n'));
    assert.equal(safeHits.length, 0, 'multiline constant SQL string concatenations must stay quiet');

    const unsafeHits = await scanJavaSnippet([
      'class Repo {',
      '  void query(java.sql.Statement stmt, String userId) throws Exception {',
      '    stmt.executeQuery("SELECT * FROM users WHERE id = \'" + userId + "\'");',
      '    stmt.executeQuery("SELECT * FROM users " +',
      '      "WHERE id = \'" + userId + "\'");',
      '  }',
      '}',
    ].join('\n'));
    assert.equal(unsafeHits.length, 2, 'both single-line and multiline variable SQL concats must fire');
  });
});
