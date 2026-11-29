'use strict';

// =============================================================================
// ADR-034 section 4: report-first is the default. A finding blocks only when its
// rule's standing is PROVEN; everything else is reported and the report says so.
// One switch (`resolveStandingMode`), one decision (`standingDecision`), one place
// blocking is decided (confidence.js `wouldBlockFinding`). Every positive has its
// quiet control: the same finding in strict mode, a proven rule, a protected floor.
// =============================================================================

const { describe, it, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const { TestResult, GateTestRunner } = require(path.join(ROOT, 'src', 'core', 'runner.js'));
const { GateTestConfig } = require(path.join(ROOT, 'src', 'core', 'config.js'));
const { normalizeFindings, summarizeFindings } = require(path.join(ROOT, 'src', 'core', 'finding-registry.js'));
const { buildProvenance } = require(path.join(ROOT, 'src', 'core', 'report-provenance.js'));

afterEach(() => standing._resetCache());

function ledgerWith(rules) {
  const f = path.join(makeTempDir('gt-reportfirst-'), 'ledger.json');
  fs.writeFileSync(f, JSON.stringify({ schemaVersion: 1, counts: { proven: rules.filter((r) => r.tp >= 100).length, warning: 0, unproven: 0, total: rules.length }, rules }));
  return f;
}

/** Run one error finding through addCheck + the registry. */
function scan({ rule, module = 'lint', rules, mode }) {
  standing._useLedger(ledgerWith(rules));
  const r = new TestResult(module, { blockThreshold: 0.7, standingMode: mode });
  r.addCheck(rule, false, { severity: 'error', file: 'a.js', message: 'boom', confidence: 0.95 });
  const [finding] = normalizeFindings([{ module, checks: r.checks }]);
  return { check: r.checks[0], finding, blocking: r.blockingErrorChecks.length, reported: r.standingReportedChecks.length, soft: r.softErrorChecks.length };
}

const proven = { ruleId: 'lint:proven', tp: 100, fp: 0, controlPairs: 1 };
const unproven = { ruleId: 'lint:unproven', tp: 2, fp: 0, controlPairs: 0 };
const poor = { ruleId: 'lint:poor', tp: 10, fp: 30, controlPairs: 1 };

describe('report-first: only a proven rule blocks', () => {
  it('an unproven rule at error is reported, keeps its severity, and does not block', () => {
    const o = scan({ rule: 'lint:unproven', rules: [unproven], mode: 'report-first' });
    assert.equal(o.check.severity, 'error');
    assert.equal(o.blocking, 0);
    assert.equal(o.reported, 1);
    assert.equal(o.soft, 0, 'reported is its own bucket, never "low confidence"');
    assert.equal(o.check.standingEffect.effect, 'report');
    assert.match(o.check.standingEffect.label, /reported, not blocking: rule not yet proven/);
    assert.equal(o.finding.blocking, false);
    assert.equal(o.check.wouldBlock, true, 'what a stricter policy would decide is preserved');
  });

  it('control: the same finding in strict mode blocks', () => {
    const o = scan({ rule: 'lint:unproven', rules: [unproven], mode: 'strict' });
    assert.equal(o.blocking, 1);
    assert.equal(o.reported, 0);
    assert.equal(o.check.standingEffect, undefined);
    assert.equal(o.finding.blocking, true);
  });

  for (const mode of ['report-first', 'strict', 'grace']) {
    it(`control: a proven rule blocks in ${mode} mode`, () => {
      const o = scan({ rule: 'lint:proven', rules: [proven], mode });
      assert.equal(o.blocking, 1);
      assert.equal(o.finding.blocking, true);
    });
  }

  it('control: grace mode still blocks the unproven rule, labelled (the ADR-021 behaviour)', () => {
    const o = scan({ rule: 'lint:unproven', rules: [unproven], mode: 'grace' });
    assert.equal(o.blocking, 1);
    assert.equal(o.check.standingEffect.grace, true);
  });

  it('a rule measured below the warning bar is not checked (info), as before', () => {
    const o = scan({ rule: 'lint:poor', rules: [poor], mode: 'report-first' });
    assert.equal(o.check.severity, 'info');
    assert.equal(o.blocking, 0);
  });

  it('a protected family keeps its warning floor: an injection rule with no evidence is a warning, never lower, never blocking', () => {
    const o = scan({ rule: 'crossFileTaint:taint:sink:eval', module: 'crossFileTaint', rules: [], mode: 'report-first' });
    assert.equal(o.check.severity, 'warning');
    assert.equal(o.blocking, 0);
    assert.equal(o.finding.standing.state, 'warning');
  });

  it('a finding a module marks liveFormatCredential BLOCKS under report-first, and says why', () => {
    standing._useLedger(ledgerWith([]));
    const r = new TestResult('secrets', { blockThreshold: 0.7, standingMode: 'report-first' });
    r.addCheck('secrets:src/a.js', false, { severity: 'error', file: 'src/a.js', message: 'potential secret', confidence: 0.95, liveFormatCredential: true });
    assert.equal(r.blockingErrorChecks.length, 1);
    assert.equal(r.checks[0].standingEffect.label, 'blocks under report-first: a live-format credential always blocks');
    assert.equal(r.checks[0].standingEffect.enforced, true);
  });

  it('control: the same error without the mark, from the secrets module, does not block (no module name or message class decides)', () => {
    const o = scan({ rule: 'secrets:src/a.js', module: 'secrets', rules: [], mode: 'report-first' });
    assert.equal(o.blocking, 0);
  });

  it('control: a marked finding still obeys strict (blocks) and a warning-level one never blocks', () => {
    standing._useLedger(ledgerWith([]));
    const w = new TestResult('secrets', { blockThreshold: 0.7, standingMode: 'report-first' });
    w.addCheck('secrets:.gitignore', false, { severity: 'warning', message: 'pattern', liveFormatCredential: true });
    assert.equal(w.blockingErrorChecks.length, 0);
  });

  it('the label is one definition', () => {
    assert.equal(standing.ALWAYS_ENFORCED_LABEL, 'blocks under report-first: a live-format credential always blocks');
  });

  it('control: an unprotected rule with the same (no) evidence is reported at error, not lowered to a warning', () => {
    const o = scan({ rule: 'lint:never-seen', rules: [], mode: 'report-first' });
    assert.equal(o.check.severity, 'error');
    assert.equal(o.reported, 1);
  });

  it('the registry counts reported errors apart from low-confidence ones', () => {
    standing._useLedger(ledgerWith([unproven]));
    const r = new TestResult('lint', { blockThreshold: 0.7, standingMode: 'report-first' });
    r.addCheck('lint:unproven', false, { severity: 'error', file: 'a.js', message: 'boom', confidence: 0.95 });
    const sum = summarizeFindings(normalizeFindings([{ module: 'lint', checks: r.checks }]));
    assert.equal(sum.reportedNotBlocking, 1);
    assert.equal(sum.softErrors, 0);
    assert.equal(sum.hiddenLowConfidence, 0);
    assert.equal(sum.blocking, 0);
  });
});

describe('resolveStandingMode: the one switch', () => {
  const r = (p) => standing.resolveStandingMode({ env: {}, ...p });
  it('defaults to report-first on every surface', () => {
    assert.equal(r({}).mode, 'report-first');
    assert.equal(r({}).source, 'default');
  });
  it('.gatetest.json "standing": "strict" (and the alias "legacy") is strict', () => {
    assert.equal(r({ explicit: 'strict' }).mode, 'strict');
    assert.equal(r({ explicit: 'legacy' }).mode, 'strict');
    assert.equal(r({ explicit: 'grace' }).mode, 'grace');
  });
  it('the env switch beats the config, and the older boolean env still maps (1 grace, 0 strict)', () => {
    assert.equal(r({ explicit: 'strict', env: { GATETEST_STANDING_MODE: 'report-first' } }).mode, 'report-first');
    assert.equal(r({ env: { GATETEST_ENFORCE_STANDING: '1' } }).mode, 'grace');
    assert.equal(r({ env: { GATETEST_ENFORCE_STANDING: '0' } }).mode, 'strict');
    assert.equal(r({ enforceBoolean: true }).mode, 'grace');
    assert.equal(r({ enforceBoolean: false }).mode, 'strict');
  });
  it('control: an unrecognised value is named and ignored, never read as a mode', () => {
    const out = r({ explicit: 'lenient' });
    assert.equal(out.mode, 'report-first');
    assert.equal(out.ignored, 'lenient');
  });
});

describe('the verdict is honest', () => {
  it('the wording has one home: the blocking line names the proven count', () => {
    assert.equal(standing.blockingLine(0), 'Blocking: only rules with proven precision block, and live-format credentials always block. 0 rules are proven today; everything else is reported.');
    assert.match(standing.blockingLine(1), /1 rule is proven today/);
    assert.match(standing.blockingLine(null), /ledger was not checked/);
    assert.equal(standing.passedLine(3), 'Passed (report-first): 3 findings reported, none from a proven rule');
  });

  async function runReport(options, config) {
    const root = makeTempDir('gt-rf-run-');
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"x","version":"1.0.0"}\n');
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'module.exports = 1;\n');
    standing._useLedger(ledgerWith([unproven]));
    const cfg = new GateTestConfig(root);
    if (config) cfg.config = { ...cfg.config, ...config };
    const runner = new GateTestRunner(cfg, { ...options });
    runner.register('lint', { async run(result) { result.addCheck('lint:unproven', false, { severity: 'error', file: 'src/a.js', message: 'boom', confidence: 0.95 }); } });
    const summary = await runner.run(['lint']);
    return { summary, runner };
  }

  const saved = { m: process.env.GATETEST_STANDING_MODE, e: process.env.GATETEST_ENFORCE_STANDING };
  const clear = () => { delete process.env.GATETEST_STANDING_MODE; delete process.env.GATETEST_ENFORCE_STANDING; };
  const restore = () => {
    for (const [k, v] of [['GATETEST_STANDING_MODE', saved.m], ['GATETEST_ENFORCE_STANDING', saved.e]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  };

  it('end to end: the default run PASSES, says the findings were reported, and carries the mode in the summary', async () => {
    clear();
    try {
      const { summary } = await runReport({});
      assert.equal(summary.gateStatus, 'PASSED');
      assert.equal(summary.checks.blockingErrors, 0);
      assert.equal(summary.checks.reportedErrors, 1);
      assert.equal(summary.standing.mode, 'report-first');
      assert.equal(summary.standing.reportedNotBlocking, 1);
      assert.equal(summary.standing.passedLine, 'Passed (report-first): 1 finding reported, none from a proven rule');
      assert.match(summary.standing.blockingLine, /Blocking: only rules with proven precision block, and live-format credentials always block\. \d+ rules? (is|are) proven today/);
    } finally { restore(); }
  });

  it('control: .gatetest.json "standing": "strict" is BLOCKED on the same finding, and says strict', async () => {
    clear();
    try {
      const { summary } = await runReport({}, { standing: 'strict' });
      assert.equal(summary.gateStatus, 'BLOCKED');
      assert.equal(summary.checks.blockingErrors, 1);
      assert.equal(summary.checks.reportedErrors, 0);
      assert.equal(summary.standing.mode, 'strict');
      assert.equal(summary.standing.passedLine, undefined);
    } finally { restore(); }
  });

  it('control: GATETEST_STANDING_MODE=strict in the environment beats the default', async () => {
    clear();
    process.env.GATETEST_STANDING_MODE = 'strict';
    try {
      const { summary } = await runReport({});
      assert.equal(summary.gateStatus, 'BLOCKED');
    } finally { restore(); }
  });

  it('the JSON provenance carries the mode', () => {
    assert.equal(buildProvenance({ standing: { mode: 'report-first', enforced: true } }).ruleStanding.mode, 'report-first');
    assert.equal(buildProvenance({ standing: { mode: 'strict', enforced: false } }).ruleStanding.mode, 'strict');
    assert.equal(buildProvenance({ standing: { mode: 'grace', enforced: true } }).ruleStanding.grace.until, standing.graceEnd());
    assert.equal(buildProvenance({}).ruleStanding.mode, 'strict', 'no standing summary: shadow, as before');
  });

  it('reportFirstReported is 0 outside report-first and when nothing was reported', () => {
    assert.equal(standing.reportFirstReported({ standing: { mode: 'report-first', reportedNotBlocking: 4 } }), 4);
    assert.equal(standing.reportFirstReported({ standing: { mode: 'strict', reportedNotBlocking: 4 } }), 0);
    assert.equal(standing.reportFirstReported({ standing: { mode: 'report-first', reportedNotBlocking: 0 } }), 0);
    assert.equal(standing.reportFirstReported({}), 0);
  });
});
