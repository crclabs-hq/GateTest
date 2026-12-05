'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const STANDING_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_STANDING_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1q-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1q-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');

const PROMOTED = [
  'terraform:azure-sql-firewall-open',
  'terraform:gcp-gke-legacy-abac',
];

function normSlug(u) {
  return String(u || '')
    .toLowerCase()
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

describe('P2.1q Wave 17 standing proof (Azure SQL firewall & GCP GKE legacy ABAC)', () => {
  it('promotes both Wave 17 rules to proven with WLB >= 0.95 and synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(STANDING_PATH, 'utf8');
    const libRaw = fs.readFileSync(LIB_STANDING_PATH, 'utf8');
    assert.equal(webRaw, libRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');

    const standing = JSON.parse(webRaw);
    for (const id of PROMOTED) {
      const entry = standing.rules.find((r) => r.ruleId === id);
      assert.ok(entry, `missing standing entry for ${id}`);
      assert.equal(entry.standing, 'proven', `${id} must be proven`);
      assert.equal(entry.controlPair, true, `${id} must retain controlPair=true`);
      assert.ok(entry.n >= 73, `${id} needs n >= 73 (got ${entry.n})`);
      assert.ok(entry.lowerBound >= 0.95, `${id} needs Wilson 95% lower bound >= 0.95 (got ${entry.lowerBound})`);
      assert.equal(entry.fp, 0, `${id} has 0 audited false positives in Wave 17`);
    }
  });

  it('has zero overlap with holdout/list.json and enforces <= 5 TP per (rule, repo)', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const holdoutDoc = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
    const holdoutSet = new Set((holdoutDoc.repos || holdoutDoc).map((r) => normSlug(r.url || r.repo || r)));

    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, PROMOTED);

    const perRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      assert.ok(!holdoutSet.has(normSlug(v.repo)), `holdout overlap: ${v.repo}`);
      const key = `${v.rule}::${v.repo}`;
      const next = (perRuleRepo.get(key) || 0) + 1;
      assert.ok(next <= 5, `ADR-034 §3 cap exceeded for ${key}`);
      perRuleRepo.set(key, next);
    }

    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 100);
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `pinned 40-hex SHA required for ${r.slug}`);
      assert.ok(!holdoutSet.has(normSlug(r.url || r.slug)), `proof holdout overlap: ${r.slug}`);
    }
  });
});
