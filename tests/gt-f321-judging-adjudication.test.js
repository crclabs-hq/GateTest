'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  ALLOWED_VERDICTS,
  adjudicateFindingJudgments,
  computeWilsonLowerBound,
  rollupRuleStandingFromJudgments,
} = require('../src/core/judging-adjudication');
const { wilsonLowerBound } = require('../src/core/rule-standing');

function makeRecord(index, {
  ruleId = 'ci-security:pr-target',
  verdictA = 'tp',
  verdictB = 'tp',
  judgeA = {},
  judgeB = {},
  adjudicator,
} = {}) {
  return {
    findingId: `f-${index}`,
    ruleId,
    judgeA: { judgeId: 'judge-alpha', model: 'model-a', provider: 'provider-a', verdict: verdictA, ...judgeA },
    judgeB: { judgeId: 'judge-beta', model: 'model-b', provider: 'provider-b', verdict: verdictB, ...judgeB },
    ...(adjudicator !== undefined ? { adjudicator } : {}),
  };
}

describe('GT-F.321: ADR-034 dual-judge adjudication and independence controls', () => {
  it('accepts consensus tp from two independent judges and counts fp/unsure against precision', () => {
    assert.deepEqual(ALLOWED_VERDICTS, ['tp', 'fp', 'unsure']);

    const tp = adjudicateFindingJudgments(makeRecord(1, { verdictA: 'tp', verdictB: 'tp' }));
    assert.equal(tp.status, 'PASSED');
    assert.equal(tp.reasonCode, 'CONSENSUS');
    assert.equal(tp.verdict, 'tp');
    assert.equal(tp.countsAgainstPrecision, false);

    const unsure = adjudicateFindingJudgments(makeRecord(2, { verdictA: 'unsure', verdictB: 'unsure' }));
    assert.equal(unsure.status, 'PASSED');
    assert.equal(unsure.verdict, 'unsure');
    assert.equal(unsure.countsAgainstPrecision, true);

    const fp = adjudicateFindingJudgments(makeRecord(3, { verdictA: 'fp', verdictB: 'fp' }));
    assert.equal(fp.status, 'PASSED');
    assert.equal(fp.verdict, 'fp');
    assert.equal(fp.countsAgainstPrecision, true);
  });

  it('blocks duplicate judgeId, shared model, and shared provider; marks missing second judge NOT CHECKED', () => {
    const dupId = adjudicateFindingJudgments(makeRecord(1, {
      judgeA: { judgeId: 'same', model: 'm1', provider: 'p1' },
      judgeB: { judgeId: 'same', model: 'm2', provider: 'p2' },
    }));
    assert.equal(dupId.status, 'BLOCKED');
    assert.equal(dupId.reasonCode, 'NON_INDEPENDENT_JUDGES');
    assert.equal(dupId.verdict, null);

    const sameModel = adjudicateFindingJudgments(makeRecord(2, {
      judgeA: { judgeId: 'j1', model: 'shared', provider: 'p1' },
      judgeB: { judgeId: 'j2', model: 'shared', provider: 'p2' },
    }));
    assert.equal(sameModel.status, 'BLOCKED');
    assert.equal(sameModel.reasonCode, 'NON_INDEPENDENT_JUDGES');

    const sameProvider = adjudicateFindingJudgments(makeRecord(3, {
      judgeA: { judgeId: 'j1', model: 'm1', provider: 'shared' },
      judgeB: { judgeId: 'j2', model: 'm2', provider: 'shared' },
    }));
    assert.equal(sameProvider.status, 'BLOCKED');
    assert.equal(sameProvider.reasonCode, 'NON_INDEPENDENT_JUDGES');

    const missingSecond = adjudicateFindingJudgments({
      findingId: 'f-4', ruleId: 'sql:concat', judgeA: { judgeId: 'j1', verdict: 'tp' },
    });
    assert.equal(missingSecond.status, 'NOT CHECKED');
    assert.equal(missingSecond.reasonCode, 'MISSING_SECOND_JUDGE');
    assert.equal(missingSecond.verdict, null);

    const badVerdict = adjudicateFindingJudgments(makeRecord(5, { verdictB: 'maybe' }));
    assert.equal(badVerdict.status, 'NOT CHECKED');
    assert.equal(badVerdict.reasonCode, 'INVALID_VERDICT');
  });

  it('holds disagreement without adjudicator as NOT CHECKED (PENDING_ADJUDICATION)', () => {
    const pending = adjudicateFindingJudgments(makeRecord(1, { verdictA: 'tp', verdictB: 'fp' }));
    assert.equal(pending.status, 'NOT CHECKED');
    assert.equal(pending.reasonCode, 'PENDING_ADJUDICATION');
    assert.equal(pending.verdict, null);
    assert.equal(pending.resolved, false);
    assert.equal(pending.requiresAdjudication, true);
  });

  it('resolves disagreements only via an independent third adjudicator and blocks reuse of judgeA/judgeB', () => {
    const resolved = adjudicateFindingJudgments(makeRecord(1, {
      verdictA: 'tp', verdictB: 'fp',
      adjudicator: { judgeId: 'judge-gamma', model: 'model-c', provider: 'provider-c', verdict: 'tp' },
    }));
    assert.equal(resolved.status, 'PASSED');
    assert.equal(resolved.reasonCode, 'ADJUDICATED');
    assert.equal(resolved.verdict, 'tp');
    assert.equal(resolved.adjudicated, true);

    const resolvedUnsure = adjudicateFindingJudgments(makeRecord(2, {
      verdictA: 'tp', verdictB: 'fp',
      adjudicator: { judgeId: 'judge-gamma', model: 'model-c', provider: 'provider-c', verdict: 'unsure' },
    }));
    assert.equal(resolvedUnsure.status, 'PASSED');
    assert.equal(resolvedUnsure.verdict, 'unsure');
    assert.equal(resolvedUnsure.countsAgainstPrecision, true);

    const sameAsA = adjudicateFindingJudgments(makeRecord(3, {
      verdictA: 'tp', verdictB: 'fp',
      adjudicator: { judgeId: 'judge-alpha', model: 'model-c', provider: 'provider-c', verdict: 'tp' },
    }));
    assert.equal(sameAsA.status, 'BLOCKED');
    assert.equal(sameAsA.reasonCode, 'NON_INDEPENDENT_ADJUDICATOR');
    assert.equal(sameAsA.verdict, null);

    const sameProviderAsB = adjudicateFindingJudgments(makeRecord(4, {
      verdictA: 'tp', verdictB: 'fp',
      adjudicator: { judgeId: 'judge-gamma', model: 'model-c', provider: 'provider-b', verdict: 'fp' },
    }));
    assert.equal(sameProviderAsB.status, 'BLOCKED');
    assert.equal(sameProviderAsB.reasonCode, 'NON_INDEPENDENT_ADJUDICATOR');
  });
});

describe('GT-F.321: Wilson 95% lower bound and unsure-penalized rule standing rollup', () => {
  it('delegates Wilson lower bound to rule-standing and returns 0 for total <= 0', () => {
    assert.equal(computeWilsonLowerBound(0, 0), 0);
    assert.equal(computeWilsonLowerBound(5, -1), 0);
    assert.equal(computeWilsonLowerBound(73, 73), wilsonLowerBound(73, 73));
    assert.ok(computeWilsonLowerBound(73, 73) >= 0.95);
    assert.ok(computeWilsonLowerBound(72, 72) < 0.95);
  });

  it('promotes a clean rule (>= 20 judged, Wilson LB >= 0.95) and blocks promotion when unsure lowers LB', () => {
    const clean = Array.from({ length: 75 }, (_, i) => makeRecord(i, { ruleId: 'rule:clean' }));
    const withUnsure = [
      ...Array.from({ length: 75 }, (_, i) => makeRecord(i, { ruleId: 'rule:unsure-penalized' })),
      makeRecord(75, { ruleId: 'rule:unsure-penalized', verdictA: 'unsure', verdictB: 'unsure' }),
    ];
    const small = Array.from({ length: 15 }, (_, i) => makeRecord(i, { ruleId: 'rule:small' }));

    const rollup = rollupRuleStandingFromJudgments([...clean, ...withUnsure, ...small]);

    assert.equal(rollup.rules['rule:clean'].standing, 'proven');
    assert.equal(rollup.rules['rule:clean'].promotionEligible, true);
    assert.ok(rollup.rules['rule:clean'].wilsonLowerBound >= 0.95);

    const penalized = rollup.rules['rule:unsure-penalized'];
    assert.equal(penalized.tp, 75);
    assert.equal(penalized.unsure, 1);
    assert.equal(penalized.total, 76);
    assert.ok(penalized.wilsonLowerBound < 0.95);
    assert.equal(penalized.standing, 'advisory');
    assert.equal(penalized.promotionEligible, false);
    assert.ok(penalized.blockingReasons.includes('WILSON_BELOW_THRESHOLD'));

    assert.equal(rollup.rules['rule:small'].standing, 'advisory');
    assert.equal(rollup.rules['rule:small'].promotionEligible, false);
    assert.ok(rollup.rules['rule:small'].blockingReasons.includes('INSUFFICIENT_SAMPLE'));
  });

  it('refuses promotion whenever pendingAdjudication > 0, unparsedFiles > 0, or blocked judgments exist', () => {
    const base = Array.from({ length: 75 }, (_, i) => makeRecord(i, { ruleId: 'rule:gated' }));

    const withPending = rollupRuleStandingFromJudgments([
      ...base, makeRecord(76, { ruleId: 'rule:gated', verdictA: 'tp', verdictB: 'fp' }),
    ]);
    assert.equal(withPending.rules['rule:gated'].standing, 'NOT CHECKED');
    assert.equal(withPending.rules['rule:gated'].pendingAdjudication, 1);
    assert.ok(withPending.rules['rule:gated'].blockingReasons.includes('PENDING_ADJUDICATION'));

    const withUnparsed = rollupRuleStandingFromJudgments(base, { unparsedFiles: 2 });
    assert.equal(withUnparsed.rules['rule:gated'].standing, 'NOT CHECKED');
    assert.ok(withUnparsed.rules['rule:gated'].blockingReasons.includes('UNPARSED_FILES_PRESENT'));

    const withBlocked = rollupRuleStandingFromJudgments([
      ...base, makeRecord(77, { ruleId: 'rule:gated', judgeA: { judgeId: 'dup' }, judgeB: { judgeId: 'dup' } }),
    ]);
    assert.equal(withBlocked.rules['rule:gated'].standing, 'advisory');
    assert.equal(withBlocked.rules['rule:gated'].blockedJudgments, 1);
    assert.ok(withBlocked.rules['rule:gated'].blockingReasons.includes('BLOCKED_JUDGMENTS'));
  });
});
