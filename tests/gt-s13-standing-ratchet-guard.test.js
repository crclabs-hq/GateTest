'use strict';

const { describe, it } = require('node:test');
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');

const {
  diffStandingLedgers,
  evaluateStandingRatchet,
  buildStandingChangePrSummary,
} = require('../src/core/standing-ratchet-guard');

const REAL_LEDGER_PATH = path.join(__dirname, '..', 'website', 'app', 'data', 'rule-standing.json');
const REAL_LEDGER = JSON.parse(fs.readFileSync(REAL_LEDGER_PATH, 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));

const makeLedger = (rules, thresholds = { z: 1.96, minJudged: 20, provenBound: 0.95, warningBound: 0.8 }) => ({
  schemaVersion: 1, thresholds, rules,
});

const provenRule = (ruleId, overrides = {}) => ({
  ruleId, standing: 'proven', n: 90, tp: 90, fp: 0, lowerBound: 0.9591,
  controlPair: true, controlPairs: 1, demoted: false,
  reason: 'proven: 90 judged findings, 0 false positives, precision lower bound 0.9591',
  judged: [{ source: 'real-world-oss-2026-12-04', judgedOn: '2026-12-04', n: 90, real: 90, acceptable: 0, falsePositive: 0 }],
  ...overrides,
});

const warningRule = (ruleId, overrides = {}) => ({
  ruleId, standing: 'warning', n: 5, tp: 5, fp: 0, lowerBound: 0.5655,
  controlPair: true, controlPairs: 1, demoted: false, reason: 'not yet proven: 5 judged findings',
  ...overrides,
});

describe('diffStandingLedgers: transition accuracy and three-state honesty', () => {
  it('returns NOT CHECKED for missing, malformed, unknown-standing, or duplicate ledgers', () => {
    assert.equal(diffStandingLedgers(null, makeLedger([])).status, 'NOT CHECKED');
    assert.equal(diffStandingLedgers(makeLedger([]), { rules: 'bad' }).status, 'NOT CHECKED');
    assert.equal(diffStandingLedgers(makeLedger([{ ruleId: 'a', standing: 'bogus' }]), makeLedger([])).status, 'NOT CHECKED');
    assert.equal(diffStandingLedgers(makeLedger([warningRule('a'), warningRule('a')]), makeLedger([])).status, 'NOT CHECKED');
    const evalBad = evaluateStandingRatchet(null, makeLedger([]));
    assert.equal(evalBad.status, 'NOT CHECKED');
    assert.equal(evalBad.requiresPr, false);
  });

  it('classifies promoted, demoted, added, removed, and unchanged rules deterministically', () => {
    const before = makeLedger([warningRule('ci-security:a'), provenRule('ci-security:b'), warningRule('ci-security:c'), warningRule('ci-security:keep')]);
    const after = makeLedger([provenRule('ci-security:a'), warningRule('ci-security:b'), warningRule('ci-security:keep'), warningRule('ci-security:new')]);
    const diff = diffStandingLedgers(before, after);
    assert.equal(diff.status, 'PASSED');
    assert.deepEqual(diff.promoted.map((x) => x.ruleId), ['ci-security:a']);
    assert.deepEqual(diff.demoted.map((x) => x.ruleId), ['ci-security:b']);
    assert.deepEqual(diff.added.map((x) => x.ruleId), ['ci-security:new']);
    assert.deepEqual(diff.removed.map((x) => x.ruleId), ['ci-security:c']);
    assert.deepEqual(diff.unchanged.map((x) => x.ruleId), ['ci-security:keep']);
  });
});

describe('evaluateStandingRatchet: control pairs for promotions, regressions, bars, and mass flips', () => {
  it('control pair: real-OSS promotion passes; low-n, forged-bound, synthetic, and no-control-pair promotions block', () => {
    const before = makeLedger([warningRule('dockerfile:x')]);
    const valid = evaluateStandingRatchet(before, makeLedger([provenRule('dockerfile:x')]));
    assert.equal(valid.status, 'PASSED');
    assert.equal(valid.requiresPr, true);
    assert.deepEqual(valid.violations, []);

    const lowN = evaluateStandingRatchet(before, makeLedger([provenRule('dockerfile:x', { n: 25, tp: 25, fp: 0, lowerBound: 0.99 })]));
    assert.equal(lowN.status, 'BLOCKED');
    assert.equal(lowN.requiresPr, false);
    assert.ok(lowN.violations.some((v) => v.code === 'insufficient_judged_evidence'));
    assert.ok(lowN.violations.some((v) => v.code === 'precision_bound_below_threshold'));

    const synth = evaluateStandingRatchet(before, makeLedger([provenRule('dockerfile:x', {
      judged: [{ source: 'synthetic-template-trial', judgedOn: '2026-12-04', n: 90, real: 90, acceptable: 0, falsePositive: 0 }],
    })]));
    assert.equal(synth.status, 'BLOCKED');
    assert.ok(synth.violations.some((v) => v.code === 'synthetic_promotion'));

    const noCtrl = evaluateStandingRatchet(before, makeLedger([provenRule('dockerfile:x', { controlPair: false, controlPairs: 0 })]));
    assert.equal(noCtrl.status, 'BLOCKED');
    assert.ok(noCtrl.violations.some((v) => v.code === 'missing_control_pair'));

    const directAdd = evaluateStandingRatchet(makeLedger([]), makeLedger([provenRule('dockerfile:sneak', { synthetic: true })]));
    assert.equal(directAdd.status, 'BLOCKED');
    assert.ok(directAdd.violations.some((v) => v.code === 'synthetic_promotion'));
  });

  it('control pair: threshold loosening blocks; unchanged or tightened thresholds pass', () => {
    const base = makeLedger([provenRule('ci-security:tag-pin')]);
    const loosened = makeLedger([provenRule('ci-security:tag-pin')], { z: 1.96, minJudged: 20, provenBound: 0.9, warningBound: 0.8 });
    const resBlock = evaluateStandingRatchet(base, loosened);
    assert.equal(resBlock.status, 'BLOCKED');
    assert.ok(resBlock.violations.some((v) => v.code === 'threshold_loosened'));

    const tightened = makeLedger([provenRule('ci-security:tag-pin')], { z: 1.96, minJudged: 25, provenBound: 0.96, warningBound: 0.85 });
    assert.equal(evaluateStandingRatchet(base, tightened).status, 'PASSED');
  });

  it('control pair: silent blocking downgrade/removal blocks; explicit reason + evidenceRef/telemetryDemotion passes', () => {
    const before = makeLedger([provenRule('terraform:public-bucket')]);
    const silentDown = evaluateStandingRatchet(before, makeLedger([warningRule('terraform:public-bucket')]));
    assert.equal(silentDown.status, 'BLOCKED');
    assert.ok(silentDown.violations.some((v) => v.code === 'silent_blocking_regression'));

    const justifiedDown = evaluateStandingRatchet(before, makeLedger([warningRule('terraform:public-bucket', {
      reason: 'FP rate rose on Terraform 1.10 dynamic blocks', evidenceRef: 'reliability-corpus/verdicts/tf-2026-12-05.json',
    })]));
    assert.equal(justifiedDown.status, 'PASSED');
    assert.equal(justifiedDown.requiresPr, true);

    const telemetryDown = evaluateStandingRatchet(before, makeLedger([warningRule('terraform:public-bucket', {
      reason: 'Field silence rate exceeded demotion threshold across 12 orgs', telemetryDemotion: true,
    })]));
    assert.equal(telemetryDown.status, 'PASSED');

    const silentRm = evaluateStandingRatchet(before, makeLedger([]));
    assert.equal(silentRm.status, 'BLOCKED');
    assert.ok(silentRm.violations.some((v) => v.code === 'silent_blocking_removal'));

    const justifiedRm = evaluateStandingRatchet(before, makeLedger([]), {
      removalReasons: { 'terraform:public-bucket': { reason: 'superseded by unified IaC rule', evidenceRef: 'ADR-040' } },
    });
    assert.equal(justifiedRm.status, 'PASSED');
    assert.equal(justifiedRm.requiresPr, true);
  });

  it('control pair: unreviewed mass demotions (>5) block; allowMassDemotion=true passes', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => `rule:${k}`);
    const before = makeLedger(ids.map((id) => warningRule(id)));
    const after = makeLedger(ids.map((id) => ({ ...warningRule(id), standing: 'unproven' })));
    const blocked = evaluateStandingRatchet(before, after);
    assert.equal(blocked.status, 'BLOCKED');
    assert.ok(blocked.violations.some((v) => v.code === 'mass_demotion_unreviewed'));

    const allowed = evaluateStandingRatchet(before, after, { allowMassDemotion: true });
    assert.equal(allowed.status, 'PASSED');
    assert.equal(allowed.requiresPr, true);
  });
});

describe('real committed website/app/data/rule-standing.json + PR markdown summary', () => {
  it('passes self-diff with requiresPr=false and blocks planted synthetic promotion or unreasoned proven removal', () => {
    const selfDiff = evaluateStandingRatchet(REAL_LEDGER, clone(REAL_LEDGER));
    assert.equal(selfDiff.status, 'PASSED');
    assert.equal(selfDiff.requiresPr, false);
    assert.equal(selfDiff.transitions.unchanged.length, REAL_LEDGER.rules.length);

    const withSynth = clone(REAL_LEDGER);
    Object.assign(withSynth.rules.find((r) => r.standing === 'warning'), {
      standing: 'proven', n: 100, tp: 100, fp: 0, lowerBound: 0.963, controlPair: true,
      judged: [{ source: 'synthetic-corpus-2026-12-05', judgedOn: '2026-12-05', n: 100, real: 100, acceptable: 0, falsePositive: 0 }],
    });
    const synthRes = evaluateStandingRatchet(REAL_LEDGER, withSynth);
    assert.equal(synthRes.status, 'BLOCKED');
    assert.ok(synthRes.violations.some((v) => v.code === 'synthetic_promotion'));

    const withoutProven = clone(REAL_LEDGER);
    const provenEntry = withoutProven.rules.find((r) => r.standing === 'proven');
    withoutProven.rules = withoutProven.rules.filter((r) => r.ruleId !== provenEntry.ruleId);
    const rmRes = evaluateStandingRatchet(REAL_LEDGER, withoutProven);
    assert.equal(rmRes.status, 'BLOCKED');
    assert.ok(rmRes.violations.some((v) => v.code === 'silent_blocking_removal' && v.ruleId === provenEntry.ruleId));
  });

  it('formats an honest markdown PR summary with exact counts and bounds (never claiming 0 noise)', () => {
    const before = makeLedger([warningRule('dockerfile:x'), provenRule('ci-security:y')]);
    const after = makeLedger([provenRule('dockerfile:x'), warningRule('ci-security:y', { reason: 'fp regression', evidenceRef: 'verdicts/y.json' })]);
    const md = buildStandingChangePrSummary(evaluateStandingRatchet(before, after));
    assert.match(md, /### Promoted Rules/);
    assert.match(md, /`dockerfile:x` \| warning -> proven \| 90 \| 90 \| 0 \| 0\.9591/);
    assert.match(md, /### Demoted Rules/);
    assert.match(md, /`ci-security:y` \| proven -> warning \| 5 \| 5 \| 0 \| 0\.5655 \| fp regression/);
    assert.doesNotMatch(md, /0(\.0)?%\s*noise|zero noise/i);
    assert.match(buildStandingChangePrSummary(evaluateStandingRatchet(null, after)), /NOT CHECKED/);
  });
});
