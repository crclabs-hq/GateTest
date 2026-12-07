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
    assert.equal(Object.getPrototypeOf(badCorpus.byRule), null);
  });
});

describe('GT-F.41 Hostile-audit hardening control pairs', () => {
  it('F1: fails closed on invalid/inconsistent candidate counts & rewards, and derives unverifiedCount conservatively', () => {
    const valid = { ruleId: 'sec:valid', tp: 73, fp: 0, unsure: 0, n: 73, distinctRepos: 50, reward: 73, notChecked: 0, unverifiedFixes: 0, unverifiedCount: 0 };
    assert.equal(stage0.evaluateStage0Gate(valid).decision, 'PROMOTE');

    const forged = [
      { ...valid, tp: NaN }, { ...valid, fp: -1 }, { ...valid, tp: 73.5, n: 73.5 }, { ...valid, tp: '73' },
      { ...valid, unverifiedCount: NaN }, { ...valid, unverifiedCount: null }, { ...valid, notChecked: -2 },
      { ...valid, n: 74 }, { ...valid, distinctRepos: 74 }, { ...valid, reward: Infinity }, { ...valid, reward: 999 },
    ];
    for (const bad of forged) {
      const g = stage0.evaluateStage0Gate(bad);
      assert.equal(g.decision, 'REJECT');
      assert.throws(() => stage0.distillCandidateRule(bad, { decision: 'PROMOTE' }), /fail-closed recheck/);
    }
    const hidNc = stage0.evaluateStage0Gate({ ...valid, unverifiedCount: 0, notChecked: 2 });
    assert.equal(hidNc.decision, 'HOLD');
    assert.equal(hidNc.metrics.unverifiedCount, 2);
    const hidUf = stage0.evaluateStage0Gate({ ...valid, unverifiedCount: 0, unverifiedFixes: 1 });
    assert.equal(hidUf.decision, 'HOLD');
    assert.equal(hidUf.metrics.unverifiedCount, 1);
  });

  it('F2: compares exact unrounded lowerBound and fpRate against thresholds (round4 only in metrics)', () => {
    const lbFail = stage0.evaluateStage0Gate({ ruleId: 'sec:lb', tp: 169, fp: 3, n: 172, distinctRepos: 50 });
    assert.equal(lbFail.metrics.lowerBound, 0.95);
    assert.equal(lbFail.decision, 'REJECT');
    assert.throws(() => stage0.distillCandidateRule({ ruleId: 'sec:lb', tp: 169, fp: 3, n: 172, distinctRepos: 50 }, { decision: 'PROMOTE' }), /fail-closed recheck/);
    assert.equal(stage0.evaluateStage0Gate({ ruleId: 'sec:lb', tp: 170, fp: 3, n: 173, distinctRepos: 50 }).decision, 'PROMOTE');

    const fpFail = stage0.evaluateStage0Gate({ ruleId: 'sec:fp', tp: 296, fp: 3, n: 299, distinctRepos: 50 }, { maxFpRate: 0.01 });
    assert.equal(fpFail.metrics.fpRate, 0.01);
    assert.equal(fpFail.decision, 'REJECT');
    assert.ok(fpFail.reasons.some((r) => r.includes('fpRate')));
    assert.equal(stage0.evaluateStage0Gate({ ruleId: 'sec:fp', tp: 297, fp: 3, n: 300, distinctRepos: 50 }, { maxFpRate: 0.01 }).decision, 'PROMOTE');
  });

  it('F3: per-repo TP cap never drops fixVerified: false and never credits unverified fixes as verified repos', () => {
    const withUnverified = makeCleanCorpus('sec:cap-honest');
    withUnverified.push({ ruleId: 'sec:cap-honest', repoSlug: 'org/repo-000', fingerprint: 'fp-unv-late', verdict: 'real', fixVerified: false, judgedOn: '2026-12-02' });
    const rUnv = stage0.runStage0Pipeline(withUnverified);
    assert.equal(rUnv.scores.byRule['sec:cap-honest'].unverifiedFixes, 1);
    assert.equal(rUnv.gates['sec:cap-honest'].decision, 'HOLD');

    const withExtraVerified = makeCleanCorpus('sec:cap-honest');
    withExtraVerified.push({ ruleId: 'sec:cap-honest', repoSlug: 'org/repo-000', fingerprint: 'fp-ver-3rd', verdict: 'real', fixVerified: true, judgedOn: '2026-12-02' });
    const rVer = stage0.runStage0Pipeline(withExtraVerified);
    assert.equal(rVer.corpus.cappedTpCount, 1);
    assert.equal(rVer.gates['sec:cap-honest'].decision, 'PROMOTE');

    const onlyUnv = stage0.ingestOutcomeCorpus([{ ruleId: 'sec:u', repoSlug: 'org/only-unv', fingerprint: 'u1', verdict: 'real', fixVerified: false, judgedOn: '2026-12-01' }]);
    assert.equal(onlyUnv.byRule['sec:u'].distinctRepos, 0);
    assert.equal(stage0.scoreOutcomeRewards(onlyUnv).byRule['sec:u'].distinctRepos, 0);
  });

  it('F4: blocks prototype-unsafe ruleIds and returns null-prototype maps', () => {
    const rows = makeCleanCorpus('sec:safe');
    for (const badId of ['__proto__', 'constructor', 'prototype']) {
      rows.push({ ruleId: badId, repoSlug: 'org/x', fingerprint: `fp-${badId}`, verdict: 'real', fixVerified: true, judgedOn: '2026-12-01' });
      assert.equal(stage0.evaluateStage0Gate({ ruleId: badId, tp: 73, fp: 0, n: 73, distinctRepos: 50 }).decision, 'REJECT');
      assert.throws(() => stage0.distillCandidateRule({ ruleId: badId, tp: 73, fp: 0, n: 73, distinctRepos: 50 }, { decision: 'PROMOTE' }), TypeError);
    }
    const res = stage0.runStage0Pipeline(rows);
    for (const m of [res.corpus.byRule, res.scores.byRule, res.gates, res.distilled]) assert.equal(Object.getPrototypeOf(m), null);
    assert.deepEqual(Object.keys(res.corpus.byRule), ['sec:safe']);
    assert.equal(res.corpus.unattributedNotChecked, 3);
    assert.equal(res.gates['sec:safe'].decision, 'HOLD');
  });

  it('F5: deterministic patternShape dedup, holdoutRepos type check, NUL rejection, trimmed ruleId, unknown verdict scoring', () => {
    const dupA = { ruleId: 'sec:d', repoSlug: 'org/r', fingerprint: 'k', verdict: 'real', patternShape: 'ast:z', judgedOn: '2026-12-01' };
    const dupB = { ruleId: 'sec:d', repoSlug: 'org/r', fingerprint: 'k', verdict: 'real', patternShape: 'ast:a', judgedOn: '2026-12-01' };
    assert.equal(stage0.ingestOutcomeCorpus([dupA, dupB]).kept[0].patternShape, 'ast:a');
    assert.equal(stage0.ingestOutcomeCorpus([dupB, dupA]).kept[0].patternShape, 'ast:a');

    assert.throws(() => stage0.ingestOutcomeCorpus([], { holdoutRepos: 'org/secret' }), TypeError);
    assert.equal(stage0.ingestOutcomeCorpus([dupA], { holdoutRepos: new Set(['org/r']) }).holdoutRejected, 1);

    const nul = stage0.ingestOutcomeCorpus([{ ...dupA, fingerprint: 'a\u0000b' }]);
    assert.equal(nul.notChecked, 1);
    assert.equal(nul.kept.length, 0);

    const trimmedCand = { ruleId: '  sec:trim  ', tp: 73, fp: 0, n: 73, distinctRepos: 50 };
    const tg = stage0.evaluateStage0Gate(trimmedCand);
    assert.equal(tg.metrics.ruleId, 'sec:trim');
    assert.equal(stage0.distillCandidateRule(trimmedCand, tg).metrics.ruleId, 'sec:trim');

    const scored = stage0.scoreOutcomeRewards({ notChecked: 0, byRule: { 'sec:x': { notChecked: 0, records: [{ verdict: 'mystery', repoSlug: 'org/a' }] } } });
    assert.equal(scored.notChecked, 1);
    assert.equal(scored.byRule['sec:x'].notChecked, 1);
    assert.equal(scored.byRule['sec:x'].unverifiedCount, 1);
  });

  it('R2-F1: enforces Stage 0 policy floors, plain-object key picking, and distillCandidateRule threshold/ruleId integrity', () => {
    const cand50 = { ruleId: 'sec:ok', tp: 73, fp: 0, unsure: 0, n: 73, distinctRepos: 50, reward: 73 };
    const cand60 = { ruleId: 'sec:ok', tp: 73, fp: 0, unsure: 0, n: 73, distinctRepos: 60, reward: 73 };
    const policyKeys = ['maxFpRate', 'minDistinctRepos', 'minLowerBound', 'minSamples'];

    for (const badOpts of ['abc', null, []]) {
      assert.throws(() => stage0.evaluateStage0Gate(cand50, badOpts), TypeError);
      assert.throws(() => stage0.distillCandidateRule(cand50, { decision: 'PROMOTE', thresholds: badOpts }), TypeError);
    }
    for (const weak of [{ minDistinctRepos: 12 }, { minSamples: 20 }, { minSamples: Number.MAX_SAFE_INTEGER + 1 }]) {
      assert.throws(() => stage0.evaluateStage0Gate(cand50, weak), RangeError);
      assert.throws(() => stage0.distillCandidateRule(cand50, { decision: 'PROMOTE', thresholds: weak }), RangeError);
    }
    assert.throws(() => stage0.distillCandidateRule(cand50, { decision: 'PROMOTE', metrics: { ruleId: 'sec:other' } }), /ruleId mismatch/);

    const held60 = stage0.evaluateStage0Gate(cand50, { minDistinctRepos: 60, extra: 'drop-me' });
    assert.equal(held60.decision, 'HOLD');
    assert.deepEqual(Object.keys(held60.thresholds).sort(), policyKeys);
    assert.equal(held60.thresholds.minDistinctRepos, 60);

    const promo60 = stage0.evaluateStage0Gate(cand60, { minDistinctRepos: 60, extra: 'drop-me' });
    assert.equal(promo60.decision, 'PROMOTE');
    const distilled = stage0.distillCandidateRule(cand60, { ...promo60, metrics: { ruleId: '  sec:ok  ' } });
    assert.equal(distilled.gate.thresholds.minDistinctRepos, 60);
    assert.deepEqual(Object.keys(distilled.gate.thresholds).sort(), policyKeys);
  });

  it('R2-F2: guards dominantPatternShape against null, fails closed on missing repoSlug, normalizes repoSlug, and rejects unsafe ruleId keys', () => {
    const withNull = stage0.scoreOutcomeRewards({
      notChecked: 0,
      byRule: {
        'sec:mix': {
          notChecked: 0,
          records: [
            null,
            { verdict: 'real', fixVerified: true, repoSlug: '  Org/Repo-A  ', patternShape: '  ast:ok  ' },
            { verdict: 'real', fixVerified: true, repoSlug: 'org/repo-a', patternShape: 'ast:ok' },
            { verdict: 'real', fixVerified: true },
            { verdict: 'acceptable', fixVerified: true, repoSlug: '   ' },
          ],
        },
      },
    });
    const r = withNull.byRule['sec:mix'];
    assert.equal(r.patternShape, 'ast:ok');
    assert.equal(r.tp, 2);
    assert.equal(r.distinctRepos, 1);
    assert.equal(r.notChecked, 3);
    assert.equal(r.unverifiedCount, 3);
    assert.equal(withNull.notChecked, 3);
    assert.equal(stage0.evaluateStage0Gate(r).decision, 'HOLD');

    const cleanOnly = stage0.scoreOutcomeRewards({
      notChecked: 0,
      byRule: { 'sec:mix': { notChecked: 0, records: [{ verdict: 'real', fixVerified: true, repoSlug: 'Org/Repo-A', patternShape: 'ast:ok' }] } },
    });
    assert.equal(cleanOnly.byRule['sec:mix'].notChecked, 0);
    assert.equal(cleanOnly.byRule['sec:mix'].distinctRepos, 1);

    for (const badKey of ['constructor', 'prototype', '__proto__', 'sec:a\u0000b', '', '  sec:pad  ']) {
      const byRule = Object.create(null);
      byRule[badKey] = { notChecked: 0, records: [] };
      assert.throws(() => stage0.scoreOutcomeRewards({ notChecked: 0, byRule }), TypeError);
    }
  });
});
