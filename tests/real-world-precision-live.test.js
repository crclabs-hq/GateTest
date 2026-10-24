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
const { splitFindings, evidenceKind, judgeRepo, NOT_RULE_EVIDENCE } = require('../scripts/real-world-precision');

describe('real-world precision: live-advisory findings', () => {
  it('npm-audit findings are counted apart from rule findings (the got case)', () => {
    const findings = [
      { rule: 'security:npm-audit' },
      { rule: 'security:npm-audit:cacheable-request' },
      { rule: 'security:npm-audit:http-cache-semantics' },
    ];
    assert.deepEqual(splitFindings(3, findings), { ruleBlocking: 0, live: 3, environment: 0, softLive: 0, softEnvironment: 0 });
  });
  it('control: a rule finding still counts against the ceiling', () => {
    const findings = [{ rule: 'security:npm-audit' }, { rule: 'security:sql-injection' }];
    assert.deepEqual(splitFindings(2, findings), { ruleBlocking: 1, live: 1, environment: 0, softLive: 0, softEnvironment: 0 });
  });
  it('control: a rule merely named like audit is not live data', () => {
    assert.equal(evidenceKind('security:npm-audit-config'), null);
    assert.equal(evidenceKind('auditLog:missing'), null);
  });
  it('unreadable report: everything is counted (never a silent pass)', () => {
    assert.deepEqual(splitFindings(5, null), { ruleBlocking: 5, live: null, environment: null, softLive: null, softEnvironment: null });
  });
});

describe('real-world precision: environment findings (the project\'s own test suite)', () => {
  it('the gin case: one unit-tests:run finding is environment evidence, so rule blocking is 0', () => {
    // The finding exactly as gin's report carried it on 2026-10-24: rule
    // identity `unit-tests:run`, module unitTests, no file (the module's
    // plain "Unit tests failed" check).
    const findings = [{ rule: 'unit-tests:run', module: 'unitTests', confidence: 1 }];
    assert.deepEqual(splitFindings(1, findings), { ruleBlocking: 0, live: 0, environment: 1, softLive: 0, softEnvironment: 0 });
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
    assert.deepEqual(splitFindings(5, findings), { ruleBlocking: 2, live: 2, environment: 1, softLive: 0, softEnvironment: 0 });
  });
  it('control: a rule merely named like tests still counts against the ceiling', () => {
    for (const rule of ['unitTests:missing-dir', 'tests:coverage', 'unit-tests:coverage', 'unit-tests:runner-config', 'unit-tests:quarantined-flaky']) {
      assert.equal(evidenceKind(rule), null, rule);
    }
    assert.deepEqual(splitFindings(2, [{ rule: 'unitTests:missing-dir' }, { rule: 'tests:coverage' }]), { ruleBlocking: 2, live: 0, environment: 0, softLive: 0, softEnvironment: 0 });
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

  });
});

// PR 6974 review (b51e6448), blocking finding 1: `findings` holds every
// error-severity finding, soft ones included (confidence < BLOCK_THRESHOLD),
// while `blocking` counts only the ones that blocked. Subtracting a SOFT
// unit-tests:run (0.4 for a test file under examples/, fixtures/, mocks/ —
// scoreFinding measured by the reviewer) from `blocking` erased a real rule
// finding. Only findings that blocked are subtracted; soft ones are counted
// apart and reported, never subtracted.
describe('real-world precision: only findings that BLOCKED are taken out of the count', () => {
  it('the reviewer\'s input: a soft unit-tests:run cannot hide a blocking rule finding', () => {
    const v = judgeRepo({ name: 'g', maxBlocking: 0 },
      { blocking: 1, findings: [{ rule: 'secrets:aws', confidence: 1 }, { rule: 'unit-tests:run', confidence: 0.4 }] });
    assert.equal(v.blocking, 1);
    assert.equal(v.ok, false);
    assert.equal(v.environment, 0);
    assert.equal(v.softEnvironment, 1);
    assert.match(v.failure, /g: 1 blocking findings, ceiling is 0/);
    assert.match(v.note, /1 soft environment finding below the block threshold \(unit-tests:run, not blocking, not subtracted\)/);
  });
  it('the same for a soft npm-audit finding (the flaw the live split carried before this PR)', () => {
    const r = splitFindings(1, [{ rule: 'security:sql-injection', confidence: 1 }, { rule: 'security:npm-audit:lodash', confidence: 0.5 }]);
    assert.deepEqual(r, { ruleBlocking: 1, live: 0, environment: 0, softLive: 1, softEnvironment: 0 });
    const v = judgeRepo({ name: 'g', maxBlocking: 0 }, { blocking: 1, findings: [{ rule: 'security:sql-injection', confidence: 1 }, { rule: 'security:npm-audit:lodash', confidence: 0.5 }] });
    assert.equal(v.ok, false);
  });
  it('the report\'s own blocking flag wins over confidence (suppressed, accepted-risk, model-judged findings do not block)', () => {
    const findings = [
      { rule: 'secrets:aws', confidence: 1, blocking: true },
      { rule: 'unit-tests:run', confidence: 1, blocking: false }, // e.g. suppressed by the repo's ignore file
    ];
    assert.deepEqual(splitFindings(1, findings), { ruleBlocking: 1, live: 0, environment: 0, softLive: 0, softEnvironment: 1 });
  });
  it('the gate threshold is the one definition: a finding exactly at BLOCK_THRESHOLD blocked', () => {
    const { BLOCK_THRESHOLD } = require('../src/core/confidence');
    assert.deepEqual(splitFindings(1, [{ rule: 'unit-tests:run', confidence: BLOCK_THRESHOLD }]), { ruleBlocking: 0, live: 0, environment: 1, softLive: 0, softEnvironment: 0 });
    assert.deepEqual(splitFindings(0, [{ rule: 'unit-tests:run', confidence: BLOCK_THRESHOLD - 0.01 }]), { ruleBlocking: 0, live: 0, environment: 0, softLive: 0, softEnvironment: 1 });
  });
  it('a report that disagrees with the summary line is not trusted: nothing is subtracted, everything counted', () => {
    // The summary said 0 blocking, the report holds one blocking finding — or
    // the summary said 2 and the report holds 1. Either way the split cannot
    // know which findings the count is made of.
    assert.deepEqual(splitFindings(0, [{ rule: 'unit-tests:run' }]), { ruleBlocking: 0, live: null, environment: null, softLive: null, softEnvironment: null, mismatch: 1 });
    assert.deepEqual(splitFindings(2, [{ rule: 'unit-tests:run' }]), { ruleBlocking: 2, live: null, environment: null, softLive: null, softEnvironment: null, mismatch: 1 });
    const v = judgeRepo({ name: 'gin', maxBlocking: 0 }, { blocking: 2, findings: [{ rule: 'unit-tests:run' }] });
    assert.equal(v.ok, false);
    assert.match(v.note, /report disagrees with the summary line \(1 blocking in the report, 2 in the summary\), all counted/);
  });
});
