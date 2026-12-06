'use strict';

// Control-pair and three-state honesty tests for [GT-F.315] (ADR-034).
const { describe, it } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  isPinnedSha, normalizeRepoSlug, verifyHoldoutSeparation,
  evaluateLaunchPrecisionGate, checkWeeklyHoldoutFreshness,
} = require('../src/core/benchmark-holdout-gate');

const ROOT = path.resolve(__dirname, '..');
const sha = (ch) => ch.repeat(40);
const makeRepos = (prefix, count, baseHex = 1) => Array.from({ length: count }, (_, i) => ({
  slug: `${prefix}/repo-${i + 1}`,
  sha: `${(baseHex + i).toString(16).padStart(2, '0')}${'a'.repeat(38)}`,
  origin: 'real-third-party',
}));

describe('[GT-F.315] verifyHoldoutSeparation (control pairs + real corpora)', () => {
  it('NEGATIVE CONTROL: disjoint pinned tuning and holdout cohorts pass cleanly', () => {
    const res = verifyHoldoutSeparation({
      tuningRepos: makeRepos('tuning-org', 3, 1),
      holdoutRepos: makeRepos('holdout-org', 3, 20),
      holdoutWeekId: '2026-W49',
    });
    assert.equal(res.status, 'PASSED');
    assert.deepEqual([res.holdoutWeekId, res.leakedRepos, res.unpinnedRepos], ['2026-W49', [], []]);
  });

  it('POSITIVE CONTROL: owner/repo overlap across URL casing and .git suffix is BLOCKED', () => {
    const res = verifyHoldoutSeparation({
      tuningRepos: [{ url: 'https://github.com/ExpressJS/Express.git', sha: sha('1') }],
      holdoutRepos: [{ url: 'git@github.com:expressjs/express', sha: sha('2') }],
      holdoutWeekId: '2026-W49',
    });
    assert.equal(res.status, 'BLOCKED');
    assert.deepEqual([res.leakedRepos.length, res.leakedRepos[0].repo, res.leakedRepos[0].matchedBy], [1, 'expressjs/express', 'slug']);
  });

  it('POSITIVE CONTROL: commit SHA overlap across renamed fork is BLOCKED', () => {
    const shared = sha('a');
    const res = verifyHoldoutSeparation({
      tuningRepos: [{ slug: 'upstream/lib', sha: shared }],
      holdoutRepos: [{ slug: 'fork-user/lib-copy', sha: shared }],
    });
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.leakedRepos[0].matchedBy, 'sha');
    assert.equal(res.leakedRepos[0].tuningRepo, 'upstream/lib');
  });

  it('POSITIVE CONTROL: unpinned SHAs (short, uppercase, branch, missing) are BLOCKED', () => {
    for (const badSha of ['deadbeef', 'A'.repeat(40), 'main', '', null]) {
      const res = verifyHoldoutSeparation({
        tuningRepos: [{ slug: 'tune/a', sha: sha('3') }],
        holdoutRepos: [{ slug: 'hold/b', sha: badSha }],
      });
      assert.equal(res.status, 'BLOCKED', `expected BLOCKED for sha=${String(badSha)}`);
      assert.equal(res.unpinnedRepos.length, 1);
      assert.equal(isPinnedSha(badSha), false);
    }
    assert.equal(normalizeRepoSlug('../escape/repo'), null);
  });

  it('THREE-STATE HONESTY: empty or missing cohorts return NOT CHECKED', () => {
    assert.equal(verifyHoldoutSeparation({}).status, 'NOT CHECKED');
    assert.equal(verifyHoldoutSeparation({ tuningRepos: [], holdoutRepos: makeRepos('h', 1) }).status, 'NOT CHECKED');
    assert.equal(verifyHoldoutSeparation({ tuningRepos: makeRepos('t', 1), holdoutRepos: [] }).status, 'NOT CHECKED');
  });

  it('REAL CORPORA: reliability-corpus/real-world.json and holdout/list.json stay separated', () => {
    const realWorld = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'real-world.json'), 'utf8'));
    const holdout = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json'), 'utf8'));
    const res = verifyHoldoutSeparation({ tuningRepos: realWorld.repos, holdoutRepos: holdout.repos, holdoutWeekId: holdout.week });
    assert.equal(res.status, 'PASSED', JSON.stringify(res));
    assert.equal(res.leakedRepos.length, 0);
    assert.equal(res.unpinnedRepos.length, 0);
  });
});

describe('[GT-F.315] evaluateLaunchPrecisionGate (control pairs + promotion gates)', () => {
  it('NEGATIVE CONTROL: rules meeting answer-key, holdout, control-pair, and parse bars pass', () => {
    const res = evaluateLaunchPrecisionGate({
      ruleResults: [
        { ruleId: 'sec:sqli', hasPositiveControl: true, hasQuietControl: true, answerKeyLower95: 0.97 },
        { ruleId: 'sec:ssrf', hasPositiveControl: true, hasQuietControl: true, tp: 80, fp: 0 },
      ],
      holdoutResults: [
        { ruleId: 'sec:sqli', holdoutFpRate: 0.005, unparsedFiles: 0 },
        { ruleId: 'sec:ssrf', fp: 0, total: 120, unparsedFiles: 0 },
      ],
    });
    assert.equal(res.status, 'PASSED');
    assert.deepEqual(res.eligibleForBlocking.map((r) => r.ruleId), ['sec:sqli', 'sec:ssrf']);
    assert.deepEqual([res.advisoryOnly, res.notCheckedRules, res.holdoutViolations], [[], [], []]);
  });

  it('THREE-STATE HONESTY: missing positive or quiet control marks rule NOT CHECKED', () => {
    const res = evaluateLaunchPrecisionGate({
      ruleResults: [
        { ruleId: 'r:no-quiet', hasPositiveControl: true, hasQuietControl: false, answerKeyLower95: 0.99 },
        { ruleId: 'r:no-pos', hasPositiveControl: false, hasQuietControl: true, answerKeyLower95: 0.99 },
      ],
      holdoutResults: [
        { ruleId: 'r:no-quiet', holdoutFpRate: 0, unparsedFiles: 0 },
        { ruleId: 'r:no-pos', holdoutFpRate: 0, unparsedFiles: 0 },
      ],
    });
    assert.equal(res.status, 'NOT CHECKED');
    assert.deepEqual(res.eligibleForBlocking, []);
    assert.equal(res.notCheckedRules.length, 2);
  });

  it('POSITIVE CONTROL: low answerKeyLower95, high holdoutFpRate, or unparsedFiles block promotion', () => {
    const lowBound = evaluateLaunchPrecisionGate({
      ruleResults: [{ ruleId: 'r:low', hasPositiveControl: true, hasQuietControl: true, answerKeyLower95: 0.92 }],
      holdoutResults: [{ ruleId: 'r:low', holdoutFpRate: 0.0, unparsedFiles: 0 }],
    });
    assert.equal(lowBound.status, 'BLOCKED');
    assert.deepEqual(lowBound.eligibleForBlocking, []);
    assert.equal(lowBound.advisoryOnly[0].ruleId, 'r:low');

    const highFp = evaluateLaunchPrecisionGate({
      ruleResults: [{ ruleId: 'r:noisy', hasPositiveControl: true, hasQuietControl: true, answerKeyLower95: 0.98 }],
      holdoutResults: [{ ruleId: 'r:noisy', holdoutFpRate: 0.03, unparsedFiles: 0 }],
    });
    assert.equal(highFp.status, 'BLOCKED');
    assert.equal(highFp.holdoutViolations[0].kind, 'fp-rate');

    const unparsed = evaluateLaunchPrecisionGate({
      ruleResults: [{ ruleId: 'r:clean', hasPositiveControl: true, hasQuietControl: true, answerKeyLower95: 0.99 }],
      holdoutResults: { unparsedFiles: 2, byRule: { 'r:clean': { holdoutFpRate: 0.0, unparsedFiles: 0 } } },
    });
    assert.equal(unparsed.status, 'BLOCKED');
    assert.deepEqual(unparsed.eligibleForBlocking, []);
    assert.equal(unparsed.holdoutViolations[0].kind, 'unparsed-files');
  });

  it('THREE-STATE HONESTY: empty or invalid inputs return NOT CHECKED', () => {
    assert.equal(evaluateLaunchPrecisionGate({}).status, 'NOT CHECKED');
    assert.equal(evaluateLaunchPrecisionGate({ ruleResults: [], holdoutResults: [] }).status, 'NOT CHECKED');
    assert.equal(evaluateLaunchPrecisionGate({
      ruleResults: [{ ruleId: 'r:x', hasPositiveControl: true, hasQuietControl: true, answerKeyLower95: 0.98 }],
      holdoutResults: { unparsedFiles: -1 },
    }).status, 'NOT CHECKED');
  });
});

describe('[GT-F.315] checkWeeklyHoldoutFreshness (control pairs + real manifest)', () => {
  it('NEGATIVE CONTROL: fresh cohort with >=5 pinned real repos passes', () => {
    const res = checkWeeklyHoldoutFreshness(
      { week: '2026-W49', pinnedOn: '2026-12-01', repos: makeRepos('real', 5, 10) },
      { now: '2026-12-05T00:00:00Z', maxAgeDays: 7 },
    );
    assert.equal(res.status, 'PASSED');
    assert.equal(res.pinnedRealCount, 5);
    assert.deepEqual(res.syntheticRepos, []);
  });

  it('POSITIVE CONTROL: stale cohort, synthetic repo, or <minRepos are BLOCKED', () => {
    const stale = checkWeeklyHoldoutFreshness({ week: '2026-W47', pinnedOn: '2026-11-10', repos: makeRepos('real', 5, 10) }, { now: '2026-12-05T00:00:00Z', maxAgeDays: 7 });
    assert.equal(stale.status, 'BLOCKED');
    assert.ok(stale.ageDays > 7);

    const synthetic = checkWeeklyHoldoutFreshness(
      { week: '2026-W49', pinnedOn: '2026-12-04', repos: [...makeRepos('real', 5, 10), { slug: 'acme/synth', sha: sha('9'), origin: 'synthetic' }] },
      { now: '2026-12-05T00:00:00Z' },
    );
    assert.equal(synthetic.status, 'BLOCKED');
    assert.deepEqual(synthetic.syntheticRepos, ['acme/synth']);

    const tooFew = checkWeeklyHoldoutFreshness({ week: '2026-W49', pinnedOn: '2026-12-04', repos: makeRepos('real', 3, 10) }, { now: '2026-12-05T00:00:00Z' });
    assert.equal(tooFew.status, 'BLOCKED');
    assert.equal(tooFew.pinnedRealCount, 3);
  });

  it('THREE-STATE HONESTY: missing/corrupt metadata returns NOT CHECKED', () => {
    assert.equal(checkWeeklyHoldoutFreshness(null, { now: '2026-12-05T00:00:00Z' }).status, 'NOT CHECKED');
    assert.equal(checkWeeklyHoldoutFreshness({ repos: [] }, { now: '2026-12-05T00:00:00Z' }).status, 'NOT CHECKED');
    assert.equal(checkWeeklyHoldoutFreshness({ pinnedOn: 'not-a-date', repos: makeRepos('r', 5) }, { now: '2026-12-05T00:00:00Z' }).status, 'NOT CHECKED');
    assert.equal(checkWeeklyHoldoutFreshness({ pinnedOn: '2027-01-01', repos: makeRepos('r', 5) }, { now: '2026-12-05T00:00:00Z' }).status, 'NOT CHECKED');
  });

  it('REAL MANIFEST: reliability-corpus/holdout/list.json passes when fresh and blocks when stale', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json'), 'utf8'));
    const fresh = checkWeeklyHoldoutFreshness(manifest, { now: '2026-12-03T00:00:00Z', maxAgeDays: 7 });
    assert.equal(fresh.status, 'PASSED', JSON.stringify(fresh));
    assert.ok(fresh.pinnedRealCount >= 5);
    assert.equal(checkWeeklyHoldoutFreshness(manifest, { now: '2026-12-15T00:00:00Z', maxAgeDays: 7 }).status, 'BLOCKED');
  });
});
