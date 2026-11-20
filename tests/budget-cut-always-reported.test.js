'use strict';

/**
 * A hosted scan the time budget cut is never reported as a full pass, whatever
 * gateStatus the engine row carries (production, 2026-11-19: 311 of 514
 * merjax.com scans had budget.deferredCount > 0 and gateStatus BLOCKED or
 * PASSED, and were sent to the host as plain passes). Shapes are rows 7381
 * and 7376. Controls: a complete run still passes, a complete blocked run
 * still blocks, non-budget deferrals are not a cut.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { cutStatusOf, presentedGateStatus, budgetBannerLines, budgetVerdictSentence } = require(path.join(root, 'src/core/gate-status.js'));
const { computeGateVerdict } = require(path.join(root, 'website/app/lib/gate-verdict.js'));
const { buildGluecronPayload } = require(path.join(root, 'website/app/lib/gluecron-callback.js'));

const budgetEntries = (n, ran, of) => Array.from({ length: n }, (_, i) => ({
  module: `m${i}`, reason: `budget 234s exhausted after ${ran} of ${of} modules`, runsIn: 'a run without --budget, or a higher one',
}));
const blocker = { module: 'secrets', rule: 'secrets:key', file: 'a.js', line: 3, message: 'key', blocking: true, inDiff: true, severity: 'error' };

function result({ gateStatus, ran, intended, deferred, entries, findings = [] }) {
  return {
    status: 'complete', modules: Array.from({ length: ran }, (_, i) => ({ name: `r${i}`, status: 'passed' })),
    totalIssues: findings.length, findings,
    engineMeta: { gateStatus, deferred: entries || budgetEntries(deferred, ran, intended), budget: { seconds: 234, ran, intended, deferredCount: deferred } },
  };
}
const row7381 = () => result({ gateStatus: 'BLOCKED', ran: 30, intended: 82, deferred: 52, findings: [blocker] });
const row7376 = () => result({ gateStatus: 'PASSED', ran: 53, intended: 82, deferred: 29 });
const payload = (r) => buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), ref: 'refs/heads/x', scanResult: r });

test('cutStatusOf: deferred modules are a cut whatever gateStatus says', () => {
  for (const g of ['PASSED', 'BLOCKED', 'REPORT_ONLY']) {
    assert.equal(cutStatusOf({ gateStatus: g, budget: { ran: 30, intended: 82, deferredCount: 52 } }), 'PARTIAL', g);
    assert.equal(cutStatusOf({ gateStatus: g, budget: { ran: 0, intended: 82, deferredCount: 82 } }), 'NOT_CHECKED', g);
    assert.equal(cutStatusOf({ gateStatus: g, budgetDeferredCount: 3, modules: { total: 5 } }), 'PARTIAL', g);
  }
});

test('row 7376 shape (PASSED, 29 deferred): partial sentence, never a clean pass', () => {
  const r = row7376();
  const v = computeGateVerdict(r, 'strict');
  assert.equal(v.partial, 'PARTIAL');
  assert.match(v.reason, /Partial: 53 of 82 modules ran.*not a pass/);
  const p = payload(r);
  assert.match(p.summary, /Partial: 53 of 82 modules ran.*not a pass/);
  assert.doesNotMatch(p.summary, /modules passed, 0 issues/);
});

test('row 7381 shape (BLOCKED, 52 deferred): the blocker stays and the cut is stated', () => {
  const r = row7381();
  const v = computeGateVerdict(r, 'strict');
  assert.equal(v.state, 'failure');
  assert.equal(v.partial, 'PARTIAL');
  assert.match(v.reason, /Partial: 30 of 82 modules ran.*not a pass/);
  const p = payload(r);
  assert.equal(p.status, 'failed');
  assert.match(p.summary, /Partial: 30 of 82/);
  assert.match(p.summary, /1 blocking finding/);
  assert.equal(presentedGateStatus(r.engineMeta), 'BLOCKED');
  assert.equal(budgetBannerLines(r.engineMeta), null, 'console keeps its BLOCKED banner');
  assert.doesNotMatch(budgetVerdictSentence(r.engineMeta), /none blocked/);
});

test('control: a PASSED run with a cut and no blocker is not a clean pass banner', () => {
  assert.equal(presentedGateStatus(row7376().engineMeta), 'PARTIAL');
  assert.match(budgetBannerLines(row7376().engineMeta)[0], /PARTIAL/);
});

test('control: a complete PASSED run still reads as a pass; a complete BLOCKED run still blocks', () => {
  const clean = result({ gateStatus: 'PASSED', ran: 82, intended: 82, deferred: 0, entries: [] });
  assert.equal(cutStatusOf(clean.engineMeta), null);
  assert.equal(computeGateVerdict(clean, 'strict').partial, null);
  assert.match(payload(clean).summary, /82 modules passed, 0 issues/);
  const blocked = result({ gateStatus: 'BLOCKED', ran: 82, intended: 82, deferred: 0, entries: [], findings: [blocker] });
  assert.equal(cutStatusOf(blocked.engineMeta), null);
  assert.equal(payload(blocked).status, 'failed');
  assert.equal(presentedGateStatus(blocked.engineMeta), 'BLOCKED');
});

test('control: non-budget deferrals are not a cut', () => {
  const entries = [
    { module: 'mutation', reason: 'runs via the GitHub Action', runsIn: 'action' },
    { module: 'x', reason: 'excluded with --skip-module', runsIn: '-' },
    { module: 'history', reason: 'needs git history', runsIn: '-' },
  ];
  const r = result({ gateStatus: 'PASSED', ran: 80, intended: 80, deferred: 0, entries });
  assert.equal(cutStatusOf(r.engineMeta), null);
  assert.equal(computeGateVerdict(r, 'strict').partial, null);
  assert.match(payload(r).summary, /80 modules passed/);
});
