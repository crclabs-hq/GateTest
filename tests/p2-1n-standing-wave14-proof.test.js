'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const standing = require('../src/core/rule-standing');
const { hasBlockingStanding } = require('../src/core/rule-standing-gate');

const ROOT = path.resolve(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1n-real-world-oss-2026-12-05.json');
const VERDICT_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'real-world-oss-2026-12-05-wave14.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');

function normUrl(u) {
  return String(u || '').toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
}

describe('P2.1n Wave 14 — Java enterprise security real-world OSS standing proof', () => {
  it('promotes 4 Java security/correctness rules with zero holdout overlap and 1:1 verdict provenance', () => {
    const ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
    const proof = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const verdict = JSON.parse(fs.readFileSync(VERDICT_PATH, 'utf8'));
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

    for (const ruleId of ['java:cipher-ecb', 'java:object-input-stream', 'java:string-reference-eq']) {
      const row = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(row, `${ruleId} must appear in rule-standing.json`);
      assert.equal(row.standing, 'proven', `${ruleId} must earn proven standing`);
      assert.equal(row.controlPair, true, `${ruleId} must have a control pair`);
      assert.ok(row.lowerBound >= standing.PROVEN_BOUND, `${ruleId} lowerBound=${row.lowerBound}`);
      assert.ok(row.distinctRepos >= standing.minDistinctRepos(row.tp), `${ruleId} distinctRepos=${row.distinctRepos}`);
      assert.equal(hasBlockingStanding(ruleId, row.module, { ledger }), true);
    }

    // Doctrine 16 holdout honesty: java:empty-catch carries 4 unseen FPs in holdout-w49-2026-11-30
    // (combined 120 TP / 4 FP, Wilson 95% lower bound 0.92 < 0.95), so it must honestly stay warning.
    const emptyCatch = ledger.rules.find((r) => r.ruleId === 'java:empty-catch');
    assert.ok(emptyCatch, 'java:empty-catch must appear in rule-standing.json');
    assert.equal(emptyCatch.standing, 'warning', 'java:empty-catch must stay warning under holdout-w49 FPs');
    assert.equal(emptyCatch.controlPair, true, 'java:empty-catch must have a control pair');
    assert.ok((emptyCatch.judged || []).some((j) => j.source === 'holdout-w49-2026-11-30' && j.falsePositive >= 4), 'java:empty-catch must preserve holdout-w49 unseen FPs');
    assert.ok(emptyCatch.lowerBound < standing.PROVEN_BOUND, `java:empty-catch lowerBound=${emptyCatch.lowerBound} must stay below PROVEN_BOUND`);
    assert.equal(hasBlockingStanding('java:empty-catch', emptyCatch.module, { ledger }), false);
  });
});
