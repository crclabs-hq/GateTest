'use strict';

/**
 * GT-F.15 — a scan that was report-only, or cut short by --budget, never
 * wears a grade, on any surface that prints one; and an engine-fallback scan
 * is never headlined "Passed".
 *
 * Every case is half of a control pair: the report-only / cut / fallback run
 * reads NOT CHECKED or partial with no grade, and the full clean run beside it
 * still gets its grade and "passed". A test that only showed the withheld
 * grade would also pass if the code withheld every grade.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { makeTempDir } = require('./helpers/tmp-dir');

const gs = require('../src/core/gate-status');
const { buildSummaryBody, gradeMain, gateOutcome } = require('../scripts/post-scan-summary-comment');
const { ConsoleReporter } = require('../src/reporters/console-reporter');
const { buildMarkdownComment, buildDescription } = require('../website/app/lib/github-callback');
const { buildGluecronPayload } = require('../website/app/lib/gluecron-callback');
const gv = require('../website/app/lib/gate-verdict');

const BUDGET_CUT = { seconds: 30, intended: 10, ran: 4, deferredCount: 6, deferred: ['a'] };
const BUDGET_ZERO = { seconds: 0, intended: 10, ran: 0, deferredCount: 10, deferred: ['a'] };

/** An on-disk report as the JSON reporter writes it. */
function report({ gateStatus = 'PASSED', enforcing = true, budget = null, errors = 0, total = 50, passed = 50 } = {}) {
  return {
    gatetest: { gateStatus },
    summary: {
      modules: { total, passed },
      checks: { errors, warnings: 0, blockingErrors: 0 },
      enforcing,
      budgetLimited: !!(budget && budget.deferredCount > 0),
      budget,
    },
    findings: [],
  };
}
const body = (r) => buildSummaryBody(r, { env: {}, owner: 'o', repo: 'r' });
const headline = (b) => b.split('\n').find((l) => l.startsWith('## '));

describe('gate-status.js — ONE ranking: a cut outranks report-only', () => {
  it('a report-only run the budget cut presents as the cut; an uncut report-only run stays report-only', () => {
    assert.equal(gs.presentedGateStatus({ gateStatus: 'REPORT_ONLY', budget: BUDGET_CUT, modules: { total: 4 } }), 'PARTIAL');
    assert.equal(gs.presentedGateStatus({ gateStatus: 'REPORT_ONLY', budget: BUDGET_ZERO }), 'NOT_CHECKED');
    assert.equal(gs.presentedGateStatus({ gateStatus: 'REPORT_ONLY', budget: { ...BUDGET_CUT, deferredCount: 0, ran: 10 } }), 'REPORT_ONLY');
    assert.equal(gs.presentedGateStatus({ gateStatus: 'REPORT_ONLY', budget: null }), 'REPORT_ONLY');
  });
  it('BLOCKED keeps its place; PASSED is untouched', () => {
    assert.equal(gs.presentedGateStatus({ gateStatus: 'BLOCKED', budget: BUDGET_CUT }), 'BLOCKED');
    assert.equal(gs.presentedGateStatus({ gateStatus: 'PASSED', budget: null }), 'PASSED');
  });
  it('the engine verdict and its exit-code contract are unchanged', () => {
    assert.equal(gs.resolveGateStatus({ gateOpen: true, reportOnly: true, modulesRan: 4, budgetDeferred: 6 }), 'REPORT_ONLY');
  });
  it('the cut sentence is the one sentence, for a report-only cut too', () => {
    const sentence = gs.budgetVerdictSentence({ gateStatus: 'REPORT_ONLY', budget: BUDGET_CUT });
    assert.equal(sentence, gs.budgetVerdictSentence({ gateStatus: 'PARTIAL', budget: BUDGET_CUT }));
    assert.match(sentence, /Partial: 4 of 10 modules ran/);
    assert.equal(gs.budgetVerdictSentence({ gateStatus: 'REPORT_ONLY', budget: null }), null, 'control: no cut, no sentence');
  });
  it('gradeWithheldReason: cut and report-only withhold, a full enforced pass does not', () => {
    assert.equal(gs.gradeWithheldReason({ gateStatus: 'REPORT_ONLY', enforcing: false }), 'REPORT_ONLY');
    assert.equal(gs.gradeWithheldReason({ gateStatus: 'REPORT_ONLY', budget: BUDGET_CUT }), 'PARTIAL');
    assert.equal(gs.gradeWithheldReason({ gateStatus: 'BLOCKED', budget: BUDGET_CUT }), 'PARTIAL');
    assert.equal(gs.gradeWithheldReason({ gateStatus: 'NOT_CHECKED' }), 'NOT_CHECKED');
    assert.equal(gs.gradeWithheldReason({ gateStatus: 'PASSED', enforcing: true, budget: null }), null);
    assert.equal(gs.gradeWithheldReason({ gateStatus: 'PASSED', budget: { ...BUDGET_CUT, deferredCount: 0 } }), null);
  });
});

describe('PR comment (scripts/post-scan-summary-comment.js)', () => {
  it('report-only: headline is NOT CHECKED, no grade', () => {
    const h = headline(body(report({ gateStatus: 'REPORT_ONLY', enforcing: false })));
    assert.match(h, /^## ◌ GateTest — Not checked/);
    assert.match(h, /report-only/);
    assert.doesNotMatch(h, /Grade|Not enforced|\/100/);
  });
  it('report-only AND budget-cut: the cut is the headline, with its one sentence, no grade', () => {
    const b = body(report({ gateStatus: 'REPORT_ONLY', enforcing: false, budget: BUDGET_CUT, total: 4, passed: 4 }));
    assert.match(headline(b), /^## ◐ GateTest — Partial/);
    assert.doesNotMatch(headline(b), /Grade/);
    assert.ok(b.includes(gs.budgetVerdictSentence({ gateStatus: 'PARTIAL', budget: BUDGET_CUT })));
  });
  it('budget-cut (PARTIAL): partial headline, the partial sentence, no grade', () => {
    const b = body(report({ gateStatus: 'PARTIAL', budget: BUDGET_CUT, total: 4, passed: 4 }));
    assert.match(headline(b), /^## ◐ GateTest — Partial/);
    assert.doesNotMatch(headline(b), /Grade/);
    assert.match(b, /Partial: 4 of 10 modules ran and none blocked/);
  });
  it('budget-cut to nothing (NOT_CHECKED): NOT CHECKED, no grade (it was an "F 0/100" before)', () => {
    const b = body(report({ gateStatus: 'NOT_CHECKED', budget: BUDGET_ZERO, total: 0, passed: 0 }));
    assert.match(headline(b), /^## ◌ GateTest — Not checked/);
    assert.doesNotMatch(headline(b), /Grade/);
  });
  it('a BLOCKED run the budget also cut is still Blocked, but its subset is not graded', () => {
    const r = report({ gateStatus: 'BLOCKED', budget: BUDGET_CUT, errors: 2, total: 4, passed: 3 });
    r.summary.checks.blockingErrors = 2;
    assert.match(headline(body(r)), /^## ■ GateTest — Blocked · budget-limited$/);
  });
  it('control: a full clean enforced scan still gets its grade and "Passed"', () => {
    const h = headline(body(report()));
    assert.match(h, /^## ● GateTest — Passed · Grade A \(100\/100\)$/);
  });
  it('control: a full BLOCKED scan still carries its grade', () => {
    const r = report({ gateStatus: 'BLOCKED', errors: 3, passed: 47 });
    r.summary.checks.blockingErrors = 3;
    assert.match(headline(body(r)), /^## ■ GateTest — Blocked · Grade B/);
  });
  it('gateOutcome ranks the cut above report-only', () => {
    assert.equal(gateOutcome(report({ gateStatus: 'REPORT_ONLY', enforcing: false, budget: BUDGET_CUT })), 'partial');
    assert.equal(gateOutcome(report({ gateStatus: 'REPORT_ONLY', enforcing: false, budget: BUDGET_ZERO })), 'notChecked');
    assert.equal(gateOutcome(report({ gateStatus: 'REPORT_ONLY', enforcing: false })), 'reportOnly');
  });
});

describe('`gatetest grade` prints no grade for a cut or report-only run', () => {
  function runGrade(r) {
    const dir = makeTempDir('gt-f15-grade-');
    fs.writeFileSync(path.join(dir, 'r.json'), JSON.stringify(r));
    let out = '';
    let err = '';
    const code = gradeMain(['--report', 'r.json'], { cwd: dir, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    return { code, out, err };
  }
  it('report-only, PARTIAL and NOT_CHECKED print nothing on stdout and say why on stderr', () => {
    for (const r of [
      report({ gateStatus: 'REPORT_ONLY', enforcing: false }),
      report({ gateStatus: 'PARTIAL', budget: BUDGET_CUT }),
      report({ gateStatus: 'NOT_CHECKED', budget: BUDGET_ZERO, total: 0, passed: 0 }),
    ]) {
      const { code, out, err } = runGrade(r);
      assert.equal(code, 0);
      assert.equal(out, '');
      assert.match(err, /not checked/);
    }
  });
  it('control: a full scan prints "<grade> <score>"', () => {
    assert.deepEqual(runGrade(report()), { code: 0, out: 'A 100\n', err: '' });
  });
});

describe('console summary', () => {
  const ANSI_RE = /\x1b\[[0-9;]*m/g; // eslint-disable-line no-control-regex
  function banner(summary) {
    const runner = new EventEmitter();
    new ConsoleReporter(runner);
    const lines = [];
    const original = console.log;
    console.log = (...a) => lines.push(a.join(' '));
    try {
      runner.emit('suite:end', {
        modules: { passed: 4, total: 4 },
        checks: { total: 8, passed: 8, failed: 0, errors: 0, blockingErrors: 0, softErrors: 0, warnings: 0, infoFindings: 0 },
        fixes: { total: 0 },
        duration: 10,
        failedModules: [],
        ...summary,
      });
    } finally { console.log = original; }
    return lines.join('\n').replace(ANSI_RE, '');
  }
  it('report-only AND budget-cut reads as the cut, never as a bare REPORT ONLY', () => {
    const out = banner({ gateStatus: 'REPORT_ONLY', budget: BUDGET_CUT });
    assert.match(out, /GATE: ◐ PARTIAL/);
    assert.match(out, /Report only: the gate was not applied either/);
    assert.doesNotMatch(out, /GATE: PASSED|Grade/);
  });
  it('controls: uncut report-only keeps its banner, a full pass keeps GATE: PASSED', () => {
    assert.match(banner({ gateStatus: 'REPORT_ONLY', budget: null }), /REPORT ONLY — 0 errors, gate not applied/);
    assert.match(banner({ gateStatus: 'PASSED', budget: null }), /GATE: PASSED/);
  });
});

describe('host callbacks never headline a fallback or a cut as Passed', () => {
  const full = () => ({
    status: 'complete', engine: 'cli', totalIssues: 0, duration: 100,
    modules: [{ name: 'lint', status: 'passed', checks: 3, issues: 0, duration: 5, details: [] }],
    engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null },
  });
  const fallback = () => ({ ...full(), engine: 'runTier', engineMeta: undefined });
  const cut = () => ({
    ...full(),
    engineMeta: { gateStatus: 'PARTIAL', deferred: [], budget: { seconds: 30, intended: 4, ran: 1, deferredCount: 3 } },
  });
  const cutReportOnly = () => ({
    ...cut(),
    engineMeta: { gateStatus: 'REPORT_ONLY', deferred: [], budget: { seconds: 30, intended: 4, ran: 1, deferredCount: 3 } },
  });
  const comment = (r, mode = 'strict') => buildMarkdownComment('o/r', 'abc1234def', r, null, mode);

  it('engine fallback: PR comment headline and commit description say partial, not Passed', () => {
    const c = comment(fallback());
    assert.match(headline(c), /^## ◐ GateTest — Partial scan, not a pass — engine fallback$/);
    assert.doesNotMatch(headline(c), /Passed/);
    const d = buildDescription(fallback(), 'strict');
    assert.match(d, /^Partial — fallback ran 1 module/);
    assert.doesNotMatch(d, /passed/i);
  });
  it('engine fallback with findings that held back: still no "Passed"', () => {
    const r = { ...fallback(), totalIssues: 2 };
    assert.doesNotMatch(headline(comment(r)), /Passed/);
    assert.match(headline(comment(r)), /Partial scan, not a pass — engine fallback, 2 findings, none blocking/);
  });
  it('engine fallback: the Gluecron payload says partial, keeps the receiver status', () => {
    const p = buildGluecronPayload({ repository: 'o/r', sha: 'abc', ref: 'refs/heads/main', scanResult: fallback() });
    assert.equal(p.status, 'passed');
    assert.match(p.summary, /^Partial scan, not a pass: the full engine was unavailable/);
    assert.doesNotMatch(p.summary, /modules? passed/);
  });
  it('the fallback sentence has one home (gate-verdict.js) and the comment quotes it', () => {
    assert.ok(comment(fallback()).includes(gv.fallbackSentence(fallback(), 1)));
    assert.equal(gv.fallbackSentence(full()), null);
  });
  it('budget cut: partial sentence, no Passed — and a report-only cut reads the same', () => {
    for (const r of [cut(), cutReportOnly()]) {
      assert.match(headline(comment(r)), /Partial scan, not a pass — 1 of 4 modules ran/);
      assert.doesNotMatch(comment(r), /All checks passed|Grade/);
      assert.match(buildDescription(r, 'strict'), /^Partial — 1 of 4 modules ran/);
      assert.match(buildGluecronPayload({ repository: 'o/r', sha: 'abc', scanResult: r }).summary, /^◐ Partial: 1 of 4 modules ran/);
    }
  });
  it('controls: a full clean scan is still "All checks passed" / "N modules passed"', () => {
    assert.match(headline(comment(full())), /^## ● GateTest — All checks passed$/);
    assert.match(buildDescription(full(), 'strict'), /^All 1 module passed/);
    assert.equal(buildGluecronPayload({ repository: 'o/r', sha: 'abc', scanResult: full() }).summary, '1 module passed, 0 issues');
  });
});
