'use strict';

// The precision corpus judges GateTest's rules on pinned code. Two kinds of
// finding are evidence about something else and are split out, printed,
// never judged and never hidden (one definition: NOT_RULE_EVIDENCE in
// scripts/real-world-precision.js):
//
//   live        `npm audit` findings come from today's advisory database, so
//               they moved got from 0 to 3 blocking on 2026-10-03 with no
//               engine change.
//   environment `unit-tests:run` is the pinned project's OWN test suite,
//               run by our toolchain as our user. On 2026-10-24 (main
//               a4056b18) gin measured 1 blocking against a ceiling of 0:
//               TestSaveUploadedFileWithPermissionFailed (context_test.go:274)
//               expects a permission error and a root user never gets one.
//               The scan environment judged gin's tests; no rule judged
//               gin's code.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { splitFindings, evidenceKind, NOT_RULE_EVIDENCE } = require('../scripts/real-world-precision');

describe('real-world precision: live-advisory findings', () => {
  it('npm-audit findings are counted apart from rule findings (the got case)', () => {
    const findings = [
      { rule: 'security:npm-audit' },
      { rule: 'security:npm-audit:cacheable-request' },
      { rule: 'security:npm-audit:http-cache-semantics' },
    ];
    assert.deepEqual(splitFindings(3, findings), { ruleBlocking: 0, live: 3, environment: 0 });
  });
  it('control: a rule finding still counts against the ceiling', () => {
    const findings = [{ rule: 'security:npm-audit' }, { rule: 'security:sql-injection' }];
    assert.deepEqual(splitFindings(2, findings), { ruleBlocking: 1, live: 1, environment: 0 });
  });
  it('control: a rule merely named like audit is not live data', () => {
    assert.equal(evidenceKind('security:npm-audit-config'), null);
    assert.equal(evidenceKind('auditLog:missing'), null);
  });
  it('unreadable report: everything is counted (never a silent pass)', () => {
    assert.deepEqual(splitFindings(5, null), { ruleBlocking: 5, live: null, environment: null });
  });
});

describe('real-world precision: environment findings (the project\'s own test suite)', () => {
  it('the gin case: one unit-tests:run finding is environment evidence, so rule blocking is 0', () => {
    // The finding exactly as gin's report carried it on 2026-10-24: rule
    // identity `unit-tests:run`, module unitTests, no file (the module's
    // plain "Unit tests failed" check).
    const findings = [{ rule: 'unit-tests:run', module: 'unitTests', confidence: 1 }];
    assert.deepEqual(splitFindings(1, findings), { ruleBlocking: 0, live: 0, environment: 1 });
    assert.equal(evidenceKind('unit-tests:run'), 'environment');
  });
  it('both kinds in one repo are split apart and a rule finding still counts (NodeGoat shape)', () => {
    const findings = [
      { rule: 'unit-tests:run' },
      { rule: 'security:npm-audit:lodash' },
      { rule: 'security:npm-audit:minimist' },
      { rule: 'security:sql-injection' },
      { rule: 'security:eval' },
    ];
    assert.deepEqual(splitFindings(5, findings), { ruleBlocking: 2, live: 2, environment: 1 });
  });
  it('control: a rule merely named like tests still counts against the ceiling', () => {
    for (const rule of ['unitTests:missing-dir', 'tests:coverage', 'unit-tests:coverage', 'unit-tests:runner-config', 'unit-tests:quarantined-flaky']) {
      assert.equal(evidenceKind(rule), null, rule);
    }
    assert.deepEqual(splitFindings(2, [{ rule: 'unitTests:missing-dir' }, { rule: 'tests:coverage' }]), { ruleBlocking: 2, live: 0, environment: 0 });
  });
  it('unreadable report: environment findings are not measured and everything is counted', () => {
    const r = splitFindings(1, null);
    assert.equal(r.environment, null);
    assert.equal(r.ruleBlocking, 1);
  });
  it('one definition: every kind is a frozen entry with a rule pattern, and the kinds are exactly live and environment', () => {
    assert.ok(Object.isFrozen(NOT_RULE_EVIDENCE));
    assert.deepEqual(NOT_RULE_EVIDENCE.map((e) => e.kind), ['live', 'environment']);
    for (const e of NOT_RULE_EVIDENCE) {
      assert.ok(e.re instanceof RegExp, `${e.kind} has a RegExp`);
      assert.equal(typeof e.source, 'string', `${e.kind} names its source`);
    }
    // The split never counts below zero when the report and the summary line disagree.
    assert.deepEqual(splitFindings(0, [{ rule: 'unit-tests:run' }]), { ruleBlocking: 0, live: 0, environment: 1 });
  });
});
