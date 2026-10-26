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

// PR 6974 round-2 review (ab0ca7bb), blocking: an untrusted split counts
// every live/environment finding. That is the safe side for a CEILING and the
// unsafe side for a recall FLOOR — NodeGoat's 12 blocking npm-audit findings
// would count toward recall. 30 rule findings + 12 live, floor 40: the
// consistent summary (42) fails at 30; a mismatched one (43) read 43, ok.
// An untrusted split on a floor is therefore NOT judgeable: not ok, and the
// gate records it as "could not be measured" so the verdict shows NOT CHECKED.
describe('real-world precision: a recall floor is never judged on an untrusted split', () => {
  const goat = { name: 'NodeGoat', minBlocking: 40 };
  const ng = [...Array(30).fill({ rule: 'security:eval', confidence: 1 }), ...Array(12).fill({ rule: 'security:npm-audit:x', confidence: 1 })];
  it('control: the consistent summary splits and FAILS the floor at 30', () => {
    const v = judgeRepo(goat, { blocking: 42, findings: ng });
    assert.equal(v.blocking, 30);
    assert.equal(v.ok, false);
    assert.equal(v.unjudged, false);
    assert.match(v.failure, /only 30 blocking findings, floor is 40/);
  });
  it('a mismatched summary cannot pass the floor: not ok, unjudged, the reason named', () => {
    const v = judgeRepo(goat, { blocking: 43, findings: ng });
    assert.equal(v.ok, false);
    assert.equal(v.unjudged, true);
    assert.match(v.failure, /^NodeGoat: could not be measured — recall floor cannot be judged: the report disagrees with the summary line \(42 blocking in the report, 43 in the summary\), so its live and environment findings cannot be separated$/);
  });
  it('an unreadable report cannot pass the floor either', () => {
    const v = judgeRepo(goat, { blocking: 42, findings: null });
    assert.equal(v.ok, false);
    assert.equal(v.unjudged, true);
    assert.match(v.failure, /^NodeGoat: could not be measured — recall floor cannot be judged: the JSON report could not be read, so its live and environment findings cannot be separated$/);
  });
  it('control: a ceiling on a MISMATCHED (read) report keeps counting everything and is judged; an unreadable one is NOT CHECKED', () => {
    // PR 7014 review: with ceiling = count, counting live/environment findings
    // on an unreadable report read them as a rule over-firing. That case is
    // now NOT CHECKED (tests/real-world-precision-unreadable.test.js).
    const unread = judgeRepo({ name: 'gin', maxBlocking: 0 }, { blocking: 1, findings: null });
    assert.equal(unread.unjudged, true);
    assert.equal(unread.ok, false);
    const v = judgeRepo({ name: 'gin', maxBlocking: 0 }, { blocking: 2, findings: [{ rule: 'unit-tests:run' }] });
    assert.equal(v.unjudged, false);
    assert.equal(v.ok, false);
    assert.equal(v.blocking, 2);
    const ok = judgeRepo({ name: 'hono', maxBlocking: 14 }, { blocking: 9, findings: [{ rule: 'x:y' }] });
    assert.equal(ok.unjudged, false);
    assert.equal(ok.ok, true, 'a mismatch under the ceiling is still under it');
  });
});
