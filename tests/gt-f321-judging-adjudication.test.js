'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  ALLOWED_VERDICTS, adjudicateFindingJudgments, computeWilsonLowerBound, rollupRuleStandingFromJudgments,
} = require('../src/core/judging-adjudication');
const { wilsonLowerBound, MIN_JUDGED, PROVEN_BOUND } = require('../src/core/rule-standing');

function makeRecord(index, { ruleId = 'ci-security:pr-target', verdictA = 'tp', verdictB = 'tp', judgeA = {}, judgeB = {}, adjudicator } = {}) {
  return {
    findingId: `f-${index}`,
    ruleId,
    judgeA: { judgeId: 'judge-alpha', model: 'model-a', provider: 'provider-a', verdict: verdictA, ...judgeA },
    judgeB: { judgeId: 'judge-beta', model: 'model-b', provider: 'provider-b', verdict: verdictB, ...judgeB },
    ...(adjudicator !== undefined ? { adjudicator } : {}),
  };
}

const makeMany = (count, opts = {}, offset = 0) => Array.from({ length: count }, (_, i) => makeRecord(offset + i, opts));
const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj[k]]));

describe('GT-F.321: ADR-034 dual-judge adjudication and independence controls', () => {
  it('accepts consensus tp from two independent judges and counts fp/unsure against precision', () => {
    assert.deepEqual(ALLOWED_VERDICTS, ['tp', 'fp', 'unsure']);
    const tp = adjudicateFindingJudgments(makeRecord(1, { verdictA: 'tp', verdictB: 'tp' }));
    assert.deepEqual(pick(tp, ['status', 'reasonCode', 'verdict', 'countsAgainstPrecision']), {
      status: 'PASSED', reasonCode: 'CONSENSUS', verdict: 'tp', countsAgainstPrecision: false,
    });
    for (const verdict of ['unsure', 'fp']) {
      const res = adjudicateFindingJudgments(makeRecord(2, { verdictA: verdict, verdictB: verdict }));
      assert.deepEqual(pick(res, ['status', 'verdict', 'countsAgainstPrecision']), { status: 'PASSED', verdict, countsAgainstPrecision: true });
    }
  });

  it('blocks duplicate judgeId, shared model, and shared provider; marks missing second judge NOT CHECKED', () => {
    const violations = [
      { judgeA: { judgeId: 'same', model: 'm1', provider: 'p1' }, judgeB: { judgeId: 'same', model: 'm2', provider: 'p2' } },
      { judgeA: { judgeId: 'j1', model: 'shared', provider: 'p1' }, judgeB: { judgeId: 'j2', model: 'shared', provider: 'p2' } },
      { judgeA: { judgeId: 'j1', model: 'm1', provider: 'shared' }, judgeB: { judgeId: 'j2', model: 'm2', provider: 'shared' } },
    ];
    for (const [idx, pair] of violations.entries()) {
      const res = adjudicateFindingJudgments(makeRecord(idx + 1, pair));
      assert.deepEqual(pick(res, ['status', 'reasonCode', 'verdict']), { status: 'BLOCKED', reasonCode: 'NON_INDEPENDENT_JUDGES', verdict: null });
    }
    const missingSecond = adjudicateFindingJudgments({ findingId: 'f-4', ruleId: 'sql:concat', judgeA: { judgeId: 'j1', verdict: 'tp' } });
    assert.deepEqual(pick(missingSecond, ['status', 'reasonCode', 'verdict']), { status: 'NOT CHECKED', reasonCode: 'MISSING_SECOND_JUDGE', verdict: null });
    const badVerdict = adjudicateFindingJudgments(makeRecord(5, { verdictB: 'maybe' }));
    assert.deepEqual(pick(badVerdict, ['status', 'reasonCode']), { status: 'NOT CHECKED', reasonCode: 'INVALID_VERDICT' });
  });

  it('holds disagreement without adjudicator as NOT CHECKED (PENDING_ADJUDICATION)', () => {
    const pending = adjudicateFindingJudgments(makeRecord(1, { verdictA: 'tp', verdictB: 'fp' }));
    assert.deepEqual(pick(pending, ['status', 'reasonCode', 'verdict', 'resolved', 'requiresAdjudication']), {
      status: 'NOT CHECKED', reasonCode: 'PENDING_ADJUDICATION', verdict: null, resolved: false, requiresAdjudication: true,
    });
  });

  it('resolves disagreements only via independent third adjudicator, blocks reuse, and rejects INVALID_ADJUDICATOR', () => {
    const resolved = adjudicateFindingJudgments(makeRecord(1, {
      verdictA: 'tp', verdictB: 'fp', adjudicator: { judgeId: 'judge-gamma', model: 'model-c', provider: 'provider-c', verdict: 'tp' },
    }));
    assert.deepEqual(pick(resolved, ['status', 'reasonCode', 'verdict', 'adjudicated']), {
      status: 'PASSED', reasonCode: 'ADJUDICATED', verdict: 'tp', adjudicated: true,
    });
    const resolvedUnsure = adjudicateFindingJudgments(makeRecord(2, {
      verdictA: 'tp', verdictB: 'fp', adjudicator: { judgeId: 'judge-gamma', model: 'model-c', provider: 'provider-c', verdict: 'unsure' },
    }));
    assert.deepEqual(pick(resolvedUnsure, ['status', 'verdict', 'countsAgainstPrecision']), {
      status: 'PASSED', verdict: 'unsure', countsAgainstPrecision: true,
    });
    for (const adjudicator of [
      { judgeId: 'judge-alpha', model: 'model-c', provider: 'provider-c', verdict: 'tp' },
      { judgeId: 'judge-gamma', model: 'model-c', provider: 'provider-b', verdict: 'fp' },
    ]) {
      const blocked = adjudicateFindingJudgments(makeRecord(3, { verdictA: 'tp', verdictB: 'fp', adjudicator }));
      assert.deepEqual(pick(blocked, ['status', 'reasonCode', 'verdict']), { status: 'BLOCKED', reasonCode: 'NON_INDEPENDENT_ADJUDICATOR', verdict: null });
    }
    for (const adjudicator of [
      { model: 'model-c', provider: 'provider-c', verdict: 'tp' },
      { judgeId: 'judge-gamma', model: 'model-c', provider: 'provider-c', verdict: 'maybe' },
      'judge-gamma',
    ]) {
      const invalid = adjudicateFindingJudgments(makeRecord(5, { verdictA: 'tp', verdictB: 'fp', adjudicator }));
      assert.deepEqual(pick(invalid, ['status', 'reasonCode', 'verdict', 'requiresAdjudication']), {
        status: 'NOT CHECKED', reasonCode: 'INVALID_ADJUDICATOR', verdict: null, requiresAdjudication: true,
      });
    }
  });

  it('rejects missing, blank, non-string, or sentinel ruleId as NOT CHECKED (MISSING_RULE_ID)', () => {
    for (const badRuleId of [undefined, null, '', '   ', 42, '__unknown__']) {
      const rec = makeRecord(1);
      if (badRuleId === undefined) delete rec.ruleId;
      else rec.ruleId = badRuleId;
      const res = adjudicateFindingJudgments(rec);
      assert.deepEqual(pick(res, ['status', 'reasonCode', 'resolved', 'verdict']), {
        status: 'NOT CHECKED', reasonCode: 'MISSING_RULE_ID', resolved: false, verdict: null,
      });
    }
    assert.equal(adjudicateFindingJudgments(null).reasonCode, 'INVALID_RECORD');
    assert.equal(adjudicateFindingJudgments([]).reasonCode, 'INVALID_RECORD');
  });
});

describe('GT-F.321: Wilson 95% lower bound and unsure-penalized rule standing rollup', () => {
  it('delegates Wilson lower bound to rule-standing and returns 0 for invalid or impossible counts', () => {
    for (const [s, t] of [[0, 0], [5, -1], [NaN, 73], [73, NaN], [null, 73], [73, null], [-1, 73], [100, 73], [74, 73], [Infinity, 73], [73, Infinity], [0, 73]]) {
      assert.equal(computeWilsonLowerBound(s, t), 0);
    }
    assert.equal(computeWilsonLowerBound(73, 73), wilsonLowerBound(73, 73));
    assert.ok(computeWilsonLowerBound(73, 73) >= 0.95);
    assert.ok(computeWilsonLowerBound(72, 72) < 0.95);
  });

  it('promotes a clean rule (>= 20 judged, Wilson LB >= 0.95) and blocks promotion when unsure lowers LB', () => {
    const rollup = rollupRuleStandingFromJudgments([
      ...makeMany(75, { ruleId: 'rule:clean' }),
      ...makeMany(75, { ruleId: 'rule:unsure-penalized' }),
      makeRecord(75, { ruleId: 'rule:unsure-penalized', verdictA: 'unsure', verdictB: 'unsure' }),
      ...makeMany(15, { ruleId: 'rule:small' }),
    ]);
    assert.deepEqual(pick(rollup.rules['rule:clean'], ['standing', 'promotionEligible']), { standing: 'proven', promotionEligible: true });
    assert.ok(rollup.rules['rule:clean'].wilsonLowerBound >= 0.95);

    const penalized = rollup.rules['rule:unsure-penalized'];
    assert.deepEqual(pick(penalized, ['tp', 'unsure', 'total', 'standing', 'promotionEligible']), {
      tp: 75, unsure: 1, total: 76, standing: 'advisory', promotionEligible: false,
    });
    assert.ok(penalized.wilsonLowerBound < 0.95);
    assert.ok(penalized.blockingReasons.includes('WILSON_BELOW_THRESHOLD'));

    assert.deepEqual(pick(rollup.rules['rule:small'], ['standing', 'promotionEligible']), { standing: 'advisory', promotionEligible: false });
    assert.ok(rollup.rules['rule:small'].blockingReasons.includes('INSUFFICIENT_SAMPLE'));
  });

  it('refuses promotion whenever pendingAdjudication > 0, unparsedFiles > 0, or blocked judgments exist', () => {
    const base = makeMany(75, { ruleId: 'rule:gated' });
    const withPending = rollupRuleStandingFromJudgments([...base, makeRecord(76, { ruleId: 'rule:gated', verdictA: 'tp', verdictB: 'fp' })]);
    assert.deepEqual(pick(withPending.rules['rule:gated'], ['standing', 'pendingAdjudication']), { standing: 'NOT CHECKED', pendingAdjudication: 1 });
    assert.ok(withPending.rules['rule:gated'].blockingReasons.includes('PENDING_ADJUDICATION'));

    const withUnparsed = rollupRuleStandingFromJudgments(base, { unparsedFiles: 2 });
    assert.equal(withUnparsed.rules['rule:gated'].standing, 'NOT CHECKED');
    assert.ok(withUnparsed.rules['rule:gated'].blockingReasons.includes('UNPARSED_FILES_PRESENT'));

    const withBlocked = rollupRuleStandingFromJudgments([...base, makeRecord(77, { ruleId: 'rule:gated', judgeA: { judgeId: 'dup' }, judgeB: { judgeId: 'dup' } })]);
    assert.deepEqual(pick(withBlocked.rules['rule:gated'], ['standing', 'status', 'blockedJudgments']), { standing: 'advisory', status: 'BLOCKED', blockedJudgments: 1 });
    assert.ok(withBlocked.rules['rule:gated'].blockingReasons.includes('BLOCKED_JUDGMENTS'));
  });

  it('computes exact cohenKappa for mixed agreement/disagreement and null when pe >= 1 or pairs empty', () => {
    const third = { judgeId: 'judge-gamma', model: 'model-c', provider: 'provider-c', verdict: 'tp' };
    const rollup = rollupRuleStandingFromJudgments([
      ...makeMany(6, { ruleId: 'rule:mixed', verdictA: 'tp', verdictB: 'tp' }),
      ...makeMany(2, { ruleId: 'rule:mixed', verdictA: 'fp', verdictB: 'fp' }, 10),
      makeRecord(20, { ruleId: 'rule:mixed', verdictA: 'tp', verdictB: 'fp', adjudicator: third }),
      makeRecord(21, { ruleId: 'rule:mixed', verdictA: 'fp', verdictB: 'tp', adjudicator: third }),
      ...makeMany(5, { ruleId: 'rule:perfect', verdictA: 'tp', verdictB: 'tp' }, 30),
      ...makeMany(5, { ruleId: 'rule:perfect', verdictA: 'fp', verdictB: 'fp' }, 40),
      ...makeMany(10, { ruleId: 'rule:all-tp' }, 50),
      { findingId: 'f-empty', ruleId: 'rule:empty-pairs', judgeA: { judgeId: 'j1', verdict: 'tp' } },
    ]);
    // po = 8/10 = 0.8, pe = 0.7*0.7 + 0.3*0.3 = 0.58 => kappa = 0.22 / 0.42 = 11 / 21
    assert.ok(Math.abs(rollup.rules['rule:mixed'].cohenKappa - (11 / 21)) < 1e-12);
    assert.equal(rollup.rules['rule:perfect'].cohenKappa, 1);
    assert.equal(rollup.rules['rule:all-tp'].cohenKappa, null);
    assert.equal(rollup.rules['rule:empty-pairs'].cohenKappa, null);
  });

  it('guards null/non-array records and null options without crashing', () => {
    const withNullOpts = rollupRuleStandingFromJudgments(makeMany(75, { ruleId: 'rule:null-opts' }), null);
    assert.deepEqual(withNullOpts.thresholds, { minJudged: MIN_JUDGED, minWilsonLb: PROVEN_BOUND });
    assert.equal(withNullOpts.status, 'PASSED');
    assert.deepEqual(pick(withNullOpts.rules['rule:null-opts'], ['standing', 'promotionEligible']), { standing: 'proven', promotionEligible: true });

    for (const badRecords of [null, undefined, 'not-an-array', { ruleId: 'x' }, 123]) {
      const res = rollupRuleStandingFromJudgments(badRecords, null);
      assert.deepEqual(pick(res, ['status', 'reasonCode', 'ruleList']), { status: 'NOT CHECKED', reasonCode: 'INVALID_RECORDS', ruleList: [] });
      assert.deepEqual(pick(res.summary, ['totalRules', 'provenRules']), { totalRules: 0, provenRules: 0 });
    }
    assert.deepEqual(pick(rollupRuleStandingFromJudgments([]), ['status', 'reasonCode']), { status: 'NOT CHECKED', reasonCode: 'NO_RECORDS' });
  });

  it('enforces Doctrine 16 threshold floors and refuses lowering minJudged or minWilsonLb below canonical bar', () => {
    const sample = [...makeMany(5, { ruleId: 'rule:small-floor' }), ...makeMany(72, { ruleId: 'rule:below-wilson' }, 10)];
    for (const weakOpts of [
      { minJudged: 0, minWilsonLb: 0 }, { minJudged: -10, minWilsonLb: -0.5 },
      { minJudged: NaN, minWilsonLb: NaN }, { minJudged: 19, minWilsonLb: 0.94 }, { minJudged: Infinity, minWilsonLb: 1.5 },
    ]) {
      const rollup = rollupRuleStandingFromJudgments(sample, weakOpts);
      assert.deepEqual(rollup.thresholds, { minJudged: MIN_JUDGED, minWilsonLb: PROVEN_BOUND });
      assert.equal(rollup.rules['rule:small-floor'].promotionEligible, false);
      assert.equal(rollup.rules['rule:below-wilson'].promotionEligible, false);
    }
    const strict = rollupRuleStandingFromJudgments(makeMany(75, { ruleId: 'rule:strict-bar' }), { minJudged: 80, minWilsonLb: 0.96 });
    assert.deepEqual(strict.thresholds, { minJudged: 80, minWilsonLb: 0.96 });
    assert.equal(strict.rules['rule:strict-bar'].promotionEligible, false);
    assert.ok(strict.rules['rule:strict-bar'].blockingReasons.includes('INSUFFICIENT_SAMPLE'));
    assert.ok(strict.rules['rule:strict-bar'].blockingReasons.includes('WILSON_BELOW_THRESHOLD'));
  });

  it('never promotes missing/blank/sentinel ruleId buckets even with 75 agreeing records', () => {
    const missing = makeMany(75).map((r) => { delete r.ruleId; return r; });
    for (const batch of [missing, makeMany(75, { ruleId: '   ' }, 100), makeMany(75, { ruleId: '__unknown__' }, 200)]) {
      const rollup = rollupRuleStandingFromJudgments(batch);
      assert.deepEqual(pick(rollup.rules.__unknown__, ['tp', 'total', 'notCheckedJudgments', 'standing', 'status', 'promotionEligible']), {
        tp: 0, total: 0, notCheckedJudgments: 75, standing: 'NOT CHECKED', status: 'NOT CHECKED', promotionEligible: false,
      });
      assert.ok(rollup.rules.__unknown__.blockingReasons.includes('MISSING_RULE_ID'));
      assert.equal(rollup.summary.provenRules, 0);
      assert.equal(rollup.status, 'NOT CHECKED');
    }
  });

  it('marks all-blocked rule buckets as status BLOCKED while keeping standing NOT CHECKED', () => {
    const allBlocked = makeMany(3, {
      ruleId: 'rule:all-blocked',
      judgeA: { judgeId: 'dup-judge', model: 'm1', provider: 'p1' },
      judgeB: { judgeId: 'dup-judge', model: 'm2', provider: 'p2' },
    });
    const rollup = rollupRuleStandingFromJudgments(allBlocked);
    assert.deepEqual(pick(rollup.rules['rule:all-blocked'], ['total', 'blockedJudgments', 'notCheckedJudgments', 'cohenKappa', 'status', 'standing', 'promotionEligible']), {
      total: 0, blockedJudgments: 3, notCheckedJudgments: 0, cohenKappa: null, status: 'BLOCKED', standing: 'NOT CHECKED', promotionEligible: false,
    });
    assert.ok(rollup.rules['rule:all-blocked'].blockingReasons.includes('BLOCKED_JUDGMENTS'));
    assert.equal(rollup.status, 'BLOCKED');

    const blockedWithUnparsed = rollupRuleStandingFromJudgments(allBlocked, { unparsedFiles: 1 });
    assert.deepEqual(pick(blockedWithUnparsed.rules['rule:all-blocked'], ['status', 'standing']), { status: 'NOT CHECKED', standing: 'NOT CHECKED' });
    assert.equal(blockedWithUnparsed.status, 'NOT CHECKED');
  });
});
