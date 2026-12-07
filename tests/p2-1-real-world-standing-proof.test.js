'use strict';

// =============================================================================
// Mechanical proof verification for P2.1 (GT-F.322):
//   - reliability-corpus/verdicts/real-world-oss-2026-12-03.json
//   - docs/proofs/p2-1-real-world-oss-2026-12-03.json
//   - website/app/data/rule-standing.json
// Verifies zero holdout overlap, 1:1 provenance with full 40-hex commit SHAs,
// ADR-034 §3 per-repo cap & diversity, Wilson 95% LB >= 0.95 for every proven
// rule, and honest non-promotion of rules with observed false positives or
// insufficient sample size.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const { hasBlockingStanding } = require(path.join(ROOT, 'src', 'core', 'rule-standing-gate.js'));

const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'real-world-oss-2026-12-03.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1-real-world-oss-2026-12-03.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');

const verdictDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
const holdoutDoc = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
const ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));

describe('P2.1 real-world verdict & proof provenance integrity', () => {
  it('has ZERO repository overlap with the 30 unseen holdout repos in reliability-corpus/holdout/list.json', () => {
    const holdoutUrls = new Set(holdoutDoc.repos.map((r) => r.url.replace(/\.git$/, '').toLowerCase()));
    const holdoutShas = new Set(holdoutDoc.repos.map((r) => r.sha.toLowerCase()));
    for (const r of proofDoc.repositories) {
      assert.ok(r.url && /^https:\/\/github\.com\//.test(r.url), `public github url required for ${r.slug}`);
      assert.match(r.sha, /^[0-9a-f]{40}$/, `full 40-hex commit sha required for ${r.slug}`);
      assert.ok(!holdoutUrls.has(r.url.replace(/\.git$/, '').toLowerCase()), `holdout overlap on url: ${r.url}`);
      assert.ok(!holdoutShas.has(r.sha.toLowerCase()), `holdout overlap on sha: ${r.sha}`);
    }
    assert.equal(proofDoc.holdoutOverlapCount, 0);
  });

  it('matches 1:1 between compact verdict rows and full source-level proof findings', () => {
    assert.equal(verdictDoc.verdicts.length, proofDoc.findings.length);
    assert.equal(verdictDoc.verdicts.length, verdictDoc.source.judgedIndividually);
    const tpPerRepo = new Map();
    for (let k = 0; k < verdictDoc.verdicts.length; k += 1) {
      const v = verdictDoc.verdicts[k];
      const f = proofDoc.findings[k];
      assert.equal(v.i, f.i);
      assert.equal(v.rule, f.rule);
      assert.equal(v.repo, f.repo);
      assert.equal(v.fingerprint, f.fingerprint);
      assert.equal(v.verdict, f.verdict);
      assert.match(f.sha, /^[0-9a-f]{40}$/);
      assert.ok(f.file && f.reason, `missing file/reason for finding #${f.i}`);
      if (v.verdict === 'real') {
        const key = `${v.rule}\0${v.repo}`;
        const n = (tpPerRepo.get(key) || 0) + 1;
        tpPerRepo.set(key, n);
        assert.ok(n <= standing.MAX_PER_REPO, `${key} exceeded ADR-034 §3 cap of ${standing.MAX_PER_REPO}`);
      }
    }
  });
});

describe('P2.1 proven rules in website/app/data/rule-standing.json', () => {
  it('promotes genuinely proven real-OSS rules with strict Wilson 95% LB >= 0.95, control pair, and repo diversity', () => {
    const proven = ledger.rules.filter((r) => r.standing === 'proven');
    assert.ok(proven.length >= 3, `expected at least 3 proven rules, got ${proven.length}`);
    for (const r of proven) {
      assert.equal(r.controlPair, true, `${r.ruleId} must have a control pair`);
      assert.ok(r.lowerBound >= standing.PROVEN_BOUND, `${r.ruleId} lowerBound ${r.lowerBound} < ${standing.PROVEN_BOUND}`);
      assert.ok(r.n >= 73, `${r.ruleId} n=${r.n} < 73`);
      assert.ok(r.distinctRepos >= standing.minDistinctRepos(r.tp), `${r.ruleId} distinctRepos=${r.distinctRepos} below ADR-034 §3 floor`);
      assert.equal(hasBlockingStanding(r.ruleId, r.module, { ledger }), true);
    }

    // Blocking security rule ci-security:branch-pin blocks even with noGrace: true
    const bpStamp = standing.standingFor('ci-security:branch-pin', 'ciSecurity', { ledger });
    assert.equal(bpStamp.state, 'proven');
    const decision = standing.standingDecision(bpStamp, { enforce: true, noGrace: true });
    assert.equal(decision.effect, 'block');
  });

  it('honestly keeps rules with real FPs or insufficient sample size at warning (never inflated to proven)', () => {
    for (const ruleId of ['dockerfile:apt-split']) {
      const row = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(row, `${ruleId} must appear in ledger`);
      assert.equal(row.standing, 'warning', `${ruleId} must honestly remain warning`);
      assert.equal(hasBlockingStanding(ruleId, row.module, { ledger }), false);
    }
    const pyUnv = ledger.rules.find((r) => r.ruleId === 'tls-security:py-unverified-context');
    assert.ok(pyUnv && pyUnv.standing === 'proven' && pyUnv.n >= 160, 'tls-security:py-unverified-context promoted in Wave 11');
    // python:pickle-load stayed warning in Wave 1 (5/106 FP) and earned proven in Wave 27 (p2-1aa, 236/241 TP, WLB >= 0.95)
    const pickle = ledger.rules.find((r) => r.ruleId === 'python:pickle-load');
    assert.ok(pickle && pickle.standing === 'proven' && pickle.lowerBound >= standing.PROVEN_BOUND);
    assert.ok(pickle.judged.some((j) => j.source === 'real-world-oss-2026-12-03' && j.falsePositive === 5));
    assert.equal(hasBlockingStanding('python:pickle-load', pickle.module, { ledger }), true);
  });
});
