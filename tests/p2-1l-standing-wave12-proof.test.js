'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const standing = require('../src/core/rule-standing');
const { hasBlockingStanding } = require('../src/core/rule-standing-gate');

const ROOT = path.resolve(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1l-real-world-oss-2026-12-05.json');
const VERDICT_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'real-world-oss-2026-12-05-wave12.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');

const ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
const proof = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
const verdict = JSON.parse(fs.readFileSync(VERDICT_PATH, 'utf8'));

function normUrl(u) {
  return String(u || '').toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
}

describe('P2.1l Wave 12 — multi-cloud DB & storage real-world OSS standing proof', () => {
  it('promotes 4 GCP/Azure DB & storage error blockers with zero holdout overlap and 1:1 verdict provenance', () => {
    const holdoutDoc = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
    const holdoutSet = new Set((holdoutDoc.repos || holdoutDoc).map((r) => normUrl(r.url || r.repo || r)));
    for (const r of proof.repositories) {
      assert.equal(holdoutSet.has(normUrl(r.url)), false, `holdout overlap: ${r.url}`);
      assert.match(r.sha, /^[0-9a-f]{40}$/, `pinned 40-hex SHA required for ${r.slug}`);
    }
    assert.equal(proof.findings.length, verdict.verdicts.length);
    for (let i = 0; i < proof.findings.length; i += 1) {
      assert.equal(proof.findings[i].fingerprint, verdict.verdicts[i].fingerprint);
      assert.equal(proof.findings[i].rule, verdict.verdicts[i].rule);
      assert.equal(proof.findings[i].verdict, verdict.verdicts[i].verdict);
    }

    const promoted = [
      'terraform:gcp-storage-public-iam',
      'terraform:gcp-sql-public-ip',
      'terraform:gcp-sql-open-network',
      'terraform:azure-storage-http-allowed',
    ];
    for (const ruleId of promoted) {
      const row = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(row, `${ruleId} must appear in rule-standing.json`);
      assert.equal(row.standing, 'proven', `${ruleId} must earn proven standing`);
      assert.equal(row.controlPair, true, `${ruleId} must have a control pair`);
      assert.ok(row.lowerBound >= standing.PROVEN_BOUND, `${ruleId} lowerBound=${row.lowerBound}`);
      assert.ok(row.distinctRepos >= standing.minDistinctRepos(row.tp), `${ruleId} distinctRepos=${row.distinctRepos}`);
      assert.equal(hasBlockingStanding(ruleId, row.module, { ledger }), true);
    }

    // Wave 12 itself does not promote rules below n=73 (other waves may promote them independently)
    for (const held of ['terraform:gcp-sql-no-ssl', 'terraform:azure-sql-firewall-open']) {
      const wave12Count = verdict.verdicts.filter((v) => v.rule === held).length;
      assert.ok(wave12Count < 73, `Wave 12 must have < 73 verdicts for ${held} (got ${wave12Count})`);
      assert.equal((verdict.apply || []).includes(held), false, `Wave 12 must not apply/promote ${held}`);
      const row = ledger.rules.find((r) => r.ruleId === held);
      assert.ok(row, `${held} must appear in ledger`);
    }
  });
});
