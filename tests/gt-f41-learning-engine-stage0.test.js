'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const STAGE0_PATH = path.join(ROOT, 'src', 'core', 'learning-engine', 'stage0.js');
const stage0 = require(STAGE0_PATH);
const { reconciledLowerBound } = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));

function makeCleanCorpus(ruleId, { count = 73, repos = 50, patternShape = 'ast:null-deref-guard' } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    ruleId,
    repoSlug: `org/repo-${String(i % repos).padStart(3, '0')}`,
    fingerprint: `fp-${ruleId}-${i}`,
    verdict: i % 10 === 0 ? 'acceptable' : 'real',
    fixVerified: true,
    patternShape,
    judgedOn: '2026-12-01',
  }));
}

describe('GT-F.41 Learning Engine Stage 0 — zero paid API / zero network proof', () => {
  it('runs end-to-end with fetch and http/https blocked and reports requiresPaidModel: false', () => {
    const orig = { fetch: globalThis.fetch, hReq: http.request, hGet: http.get, sReq: https.request, sGet: https.get };
    const blockNet = () => { throw new Error('network/API egress is strictly forbidden in Stage 0'); };
    globalThis.fetch = blockNet;
    http.request = blockNet; http.get = blockNet; https.request = blockNet; https.get = blockNet;

    try {
      const res = stage0.runStage0Pipeline(makeCleanCorpus('quality:null-guard'));
      assert.equal(res.requiresPaidModel, false);
      assert.equal(res.corpus.requiresPaidModel, false);
      assert.equal(res.scores.requiresPaidModel, false);
      assert.equal(res.gates['quality:null-guard'].decision, 'PROMOTE');

      const manifest = res.distilled['quality:null-guard'];
      assert.equal(manifest.schemaVersion, 1);
      assert.equal(manifest.stage, 'stage0-deterministic');
      assert.equal(manifest.requiresPaidModel, false);
      assert.equal(manifest.ruleId, 'quality:null-guard');
      assert.equal(manifest.patternShape, 'ast:null-deref-guard');
      assert.match(manifest.manifestDigest, /^[0-9a-f]{64}$/);
    } finally {
      globalThis.fetch = orig.fetch;
      http.request = orig.hReq; http.get = orig.hGet; https.request = orig.sReq; https.get = orig.sGet;
    }
  });

  it('stage0.js has zero network or paid-model SDK imports and reuses rule-standing math', () => {
    const src = fs.readFileSync(STAGE0_PATH, 'utf8');
    assert.doesNotMatch(src, /require\s*\(\s*['"](?:node:)?(?:http|https|net|tls|dns|undici|anthropic|openai|@anthropic-ai|@google\/generative-ai)['"]\s*\)/);
    assert.doesNotMatch(src, /\bfetch\s*\(/);
    assert.match(src, /require\s*\(\s*['"]\.\.\/rule-standing['"]\s*\)/);
    assert.match(src, /\breconciledLowerBound\b/);
  });
});

describe('GT-F.41 Control pair — clean PROMOTE vs noisy / holdout / low-sample refusal', () => {
  it('promotes clean candidate (n >= 73, 0 FP, >= 50 distinct repos) deterministically across orderings', () => {
    const clean = makeCleanCorpus('sec:safe-eval');
    const r1 = stage0.runStage0Pipeline(clean);
    const r2 = stage0.runStage0Pipeline([...clean].reverse());
    const s1 = r1.scores.byRule['sec:safe-eval'];

    assert.equal(s1.n, 73);
    assert.equal(s1.tp, 73);
    assert.equal(s1.fp, 0);
    assert.equal(s1.distinctRepos, 50);
    assert.equal(s1.reward, 73);
    assert.equal(s1.fpRate, 0);
    assert.equal(s1.lowerBound, Math.round(reconciledLowerBound(73, 73) * 10000) / 10000);
    assert.ok(s1.lowerBound >= 0.95);
    assert.equal(r1.gates['sec:safe-eval'].decision, 'PROMOTE');
    assert.deepEqual(r1.distilled['sec:safe-eval'], r2.distilled['sec:safe-eval']);
  });

  it('rejects noisy candidate (10% FP) and refuses distillation even with a forged gate object', () => {
    const rows = makeCleanCorpus('quality:noisy-rule', { count: 90, repos: 50 });
    for (let i = 0; i < 10; i += 1) {
      rows.push({ ruleId: 'quality:noisy-rule', repoSlug: `org/fp-repo-${i}`, fingerprint: `fp-noisy-${i}`, verdict: 'false-positive', judgedOn: '2026-12-01' });
    }
    const cand = stage0.scoreOutcomeRewards(stage0.ingestOutcomeCorpus(rows)).byRule['quality:noisy-rule'];
    const gate = stage0.evaluateStage0Gate(cand);

    assert.equal(cand.n, 100);
    assert.equal(cand.fp, 10);
    assert.equal(cand.fpRate, 0.1);
    assert.equal(cand.reward, 40);
    assert.equal(gate.decision, 'REJECT');
    assert.ok(gate.reasons.some((r) => r.includes('fpRate')));
    assert.throws(() => stage0.distillCandidateRule(cand, gate), /refusing to distill non-PROMOTE/);
    assert.throws(() => stage0.distillCandidateRule(cand, { decision: 'PROMOTE' }), /fail-closed recheck/);
  });

  it('rejects holdout-contaminated candidate fail-closed and excludes holdout rows', () => {
    const rows = makeCleanCorpus('quality:holdout-leak');
    rows.push({ ruleId: 'quality:holdout-leak', repoSlug: 'Holdout-Org/Secret-Benchmark', fingerprint: 'fp-holdout-1', verdict: 'real', fixVerified: true, judgedOn: '2026-12-02' });
    const res = stage0.runStage0Pipeline(rows, { holdoutRepos: ['holdout-org/secret-benchmark'] });

    assert.equal(res.corpus.holdoutRejected, 1);
    assert.equal(res.corpus.holdoutContaminated, true);
    assert.deepEqual(res.corpus.holdoutReposHit, ['holdout-org/secret-benchmark']);
    assert.equal(res.corpus.kept.length, 73);
    assert.equal(res.gates['quality:holdout-leak'].decision, 'REJECT');
    assert.equal(res.distilled['quality:holdout-leak'], undefined);
  });

  it('holds low-sample candidate (n=5) and refuses distillation or weakened gate policy', () => {
    const cand = stage0.scoreOutcomeRewards(stage0.ingestOutcomeCorpus(makeCleanCorpus('quality:low-sample', { count: 5, repos: 5 }))).byRule['quality:low-sample'];
    const gate = stage0.evaluateStage0Gate(cand);

    assert.equal(cand.n, 5);
    assert.equal(gate.decision, 'HOLD');
    assert.ok(gate.reasons.some((r) => r.includes('insufficient samples')));
    assert.throws(() => stage0.distillCandidateRule(cand, gate), /refusing to distill non-PROMOTE/);
    assert.throws(() => stage0.evaluateStage0Gate(cand, { minLowerBound: 0.8 }), RangeError);
    assert.throws(() => stage0.evaluateStage0Gate(cand, { maxFpRate: 0.2 }), RangeError);
  });
});

describe('GT-F.41 Anti-gaming — per-repo TP cap <= 2, FPs never capped, conservative dedup', () => {
  it('caps 100 TPs from a single repo at 2 so single-repo spam cannot pass the gate', () => {
    const spam = Array.from({ length: 100 }, (_, i) => ({
      ruleId: 'quality:single-repo-spam', repoSlug: 'org/monorepo-only',
      fingerprint: `fp-spam-${i}`, verdict: 'real', fixVerified: true, judgedOn: '2026-12-01',
    }));
    const res = stage0.runStage0Pipeline(spam);
    const cand = res.scores.byRule['quality:single-repo-spam'];

    assert.equal(res.corpus.cappedTpCount, 98);
    assert.equal(cand.tp, 2);
    assert.equal(cand.distinctRepos, 1);
    assert.equal(res.gates['quality:single-repo-spam'].decision, 'HOLD');
    assert.equal(res.distilled['quality:single-repo-spam'], undefined);
  });

  it('never caps false positives from a single repo and resolves duplicate conflicts conservatively', () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      ruleId: 'quality:fp-flood', repoSlug: 'org/same-repo',
      fingerprint: `fp-bad-${i}`, verdict: 'false-positive', judgedOn: '2026-12-01',
    }));
    rows.push(
      { ruleId: 'quality:fp-flood', repoSlug: 'org/other', fingerprint: 'dup-1', verdict: 'real', judgedOn: '2026-12-01' },
      { ruleId: 'quality:fp-flood', repoSlug: 'org/other', fingerprint: 'dup-1', verdict: 'false-positive', judgedOn: '2026-12-02' },
    );
    const res = stage0.runStage0Pipeline(rows);
    const cand = res.scores.byRule['quality:fp-flood'];

    assert.equal(res.corpus.duplicatesRemoved, 1);
    assert.equal(res.corpus.cappedTpCount, 0);
    assert.equal(cand.fp, 21);
    assert.equal(cand.reward, -105);
    assert.equal(res.gates['quality:fp-flood'].decision, 'REJECT');
  });
});

describe('GT-F.41 Three-state honesty — malformed/unverifiable rows never fake a pass', () => {
  it('increments notChecked on malformed records and blocks PROMOTE on an otherwise clean corpus', () => {
    const rows = makeCleanCorpus('quality:honest-gate');
    rows.push(
      { ruleId: 'quality:honest-gate', repoSlug: 'org/bad-1', fingerprint: '', verdict: 'real', judgedOn: '2026-12-01' },
      { ruleId: 'quality:honest-gate', repoSlug: 'org/bad-2', fingerprint: 'ok', verdict: 'unknown-verdict', judgedOn: '2026-12-01' },
      null,
    );
    const res = stage0.runStage0Pipeline(rows);
    const cand = res.scores.byRule['quality:honest-gate'];

    assert.equal(res.corpus.notChecked, 3);
    assert.equal(cand.notChecked, 3);
    assert.equal(cand.unverifiedCount, 3);
    assert.equal(res.gates['quality:honest-gate'].decision, 'HOLD');
    assert.ok(res.gates['quality:honest-gate'].reasons.some((r) => r.includes('three-state honesty')));
    assert.equal(res.distilled['quality:honest-gate'], undefined);
  });

  it('treats fixVerified: false as 0 reward and unverified, and handles non-array input fail-closed', () => {
    const rows = makeCleanCorpus('quality:unverified-fix');
    rows[0].fixVerified = false;
    const res = stage0.runStage0Pipeline(rows);
    const cand = res.scores.byRule['quality:unverified-fix'];
    assert.equal(cand.tp, 72);
    assert.equal(cand.unverifiedFixes, 1);
    assert.equal(cand.unverifiedCount, 1);
    assert.equal(res.gates['quality:unverified-fix'].decision, 'HOLD');

    const badCorpus = stage0.ingestOutcomeCorpus(null);
    assert.equal(badCorpus.notChecked, 1);
    assert.deepEqual(badCorpus.kept, []);
  });
});
