/**
 * GT-F.86 — a run that is both report-only and cut leads with the cut.
 *
 * src/core/plain-summary.js tested `gateStatus === 'REPORT_ONLY'` before the
 * budget-cut block, so `--report-only --budget 30` printed "Report only — N
 * errors found, gate not applied" and never said how few modules ran. The gate
 * line above it (src/core/gate-status.js presentedGateStatus) already ranks the
 * cut over report-only, so the headline said PARTIAL while the recap said
 * "report only". The recap now reads the same presented verdict.
 *
 * Control pair: the runs where only ONE state applies are unchanged — a
 * report-only run with no cut still prints the report-only block, and a cut run
 * that is not report-only still prints the cut block alone.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { plainSummaryLines } = require('../src/core/plain-summary');
const { budgetVerdictSentence, presentedGateStatus } = require('../src/core/gate-status');

const text = (summary) => plainSummaryLines(summary, {}, { color: false }).join('\n');
/** First line after the rule: the headline of the recap. */
const lead = (summary) => plainSummaryLines(summary, {}, { color: false }).filter((l) => !/^\s*─+$/.test(l))[0].trim();

const checks = { errors: 3, blockingErrors: 3, softErrors: 0, warnings: 0, baselined: 0 };
const cutBudget = (ran, intended) => ({ seconds: 30, intended, ran, deferredCount: intended - ran });

test('report-only AND cut (some ran): leads with the Partial sentence, then says report-only', () => {
  const s = { gateStatus: 'REPORT_ONLY', checks, modules: { total: 4 }, budget: cutBudget(4, 20) };
  assert.equal(presentedGateStatus(s), 'PARTIAL');
  assert.equal(lead(s), budgetVerdictSentence(s));
  assert.match(lead(s), /Partial: 4 of 20 modules ran/);
  const out = text(s);
  assert.doesNotMatch(out, /Report only — /, 'the report-only headline must not lead or appear');
  assert.match(out, /Also report only: the gate was not applied/);
  assert.match(out, /Next: rerun the same command without --budget/);
  assert.doesNotMatch(out, /You're good/);
});

test('report-only AND cut (none ran): leads with the Not checked sentence', () => {
  const s = { gateStatus: 'REPORT_ONLY', checks: { errors: 0 }, modules: { total: 0 }, budget: cutBudget(0, 20) };
  assert.equal(lead(s), budgetVerdictSentence(s));
  assert.match(lead(s), /Not checked: the 30s budget ran out before any of 20 modules started/);
  assert.match(text(s), /Also report only/);
});

test('CONTROL: report-only with no cut is the unchanged report-only block', () => {
  const s = { gateStatus: 'REPORT_ONLY', checks, modules: { total: 20 }, budget: { seconds: 30, intended: 20, ran: 20, deferredCount: 0 } };
  assert.match(lead(s), /^Report only — 3 errors found, gate not applied\.$/);
  const out = text(s);
  assert.match(out, /Drop --report-only \(or pass --strict\) to enforce/);
  assert.doesNotMatch(out, /Partial|Not checked|Also report only|--budget/);
  // and with no budget object at all
  assert.match(lead({ gateStatus: 'REPORT_ONLY', checks }), /^Report only — 3 errors found/);
});

test('CONTROL: a cut run that is not report-only prints the cut block alone, as before', () => {
  const partial = { gateStatus: 'PARTIAL', checks: { errors: 0 }, modules: { total: 4 }, budget: cutBudget(4, 20) };
  assert.match(lead(partial), /Partial: 4 of 20 modules ran/);
  assert.doesNotMatch(text(partial), /report only/i);
  assert.match(text(partial), /Next: rerun the same command without --budget/);
  const none = { gateStatus: 'NOT_CHECKED', checks: { errors: 0 }, modules: { total: 0 }, budget: cutBudget(0, 20) };
  assert.match(lead(none), /Not checked: /);
  assert.doesNotMatch(text(none), /report only/i);
});

test('CONTROL: BLOCKED and PASSED keep their place — a cut number does not turn them into the cut block', () => {
  const blockedRun = { gateStatus: 'BLOCKED', checks: { blockingErrors: 2, errors: 2 }, modules: { total: 4 }, budget: cutBudget(4, 20) };
  assert.match(text(blockedRun), /2 issues are blocking this commit/);
  assert.doesNotMatch(text(blockedRun), /Partial:/);
  const passed = { gateStatus: 'PASSED', checks: {}, modules: { total: 20 } };
  assert.match(text(passed), /You're good/);
});
