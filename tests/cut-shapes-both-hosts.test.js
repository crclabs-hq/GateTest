'use strict';

/**
 * The two production cut shapes (rows 7381 and 7376, 2026-11-19) through both
 * hosts' verdict mappers. A BLOCKED run the budget cut used to read "none
 * blocked" in the host summary because partialSentence passed the cut's own
 * status (PARTIAL) where budgetVerdictSentence reads the real gateStatus.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { toCommitState } = require(path.join(root, 'website/app/lib/github-callback.js'));
const { buildGluecronPayload } = require(path.join(root, 'website/app/lib/gluecron-callback.js'));
const { partialSummaryOf } = require(path.join(root, 'website/app/lib/gate-verdict.js'));

const entries = (n) => Array.from({ length: n }, (_, i) => ({
  module: `m${i}`, reason: 'budget 234s exhausted after 30 of 82 modules', runsIn: 'a run without --budget, or a higher one',
}));
const blocker = { module: 'secrets', rule: 'secrets:key', file: 'a.js', line: 3, message: 'key', blocking: true, inDiff: true, severity: 'error' };

function result({ gateStatus, ran, intended, deferred, findings = [] }) {
  return {
    status: 'complete', modules: Array.from({ length: ran }, (_, i) => ({ name: `r${i}`, status: 'passed' })),
    totalIssues: findings.length, findings,
    engineMeta: { gateStatus, deferred: entries(deferred), budget: { seconds: 234, ran, intended, deferredCount: deferred } },
  };
}
const row7381 = () => result({ gateStatus: 'BLOCKED', ran: 30, intended: 82, deferred: 52, findings: [blocker] });
const row7376 = () => result({ gateStatus: 'PASSED', ran: 30, intended: 82, deferred: 52 });
const payload = (r) => buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), ref: 'refs/heads/x', scanResult: r });

test('GitHub: 7381 -> failure, 7376 -> error', () => {
  assert.equal(toCommitState(row7381(), 'strict'), 'failure');
  assert.equal(toCommitState(row7376(), 'strict'), 'error');
});

test('Merjax: 7381 -> failed; 7376 says partial in the summary', () => {
  assert.equal(payload(row7381()).status, 'failed');
  // gluecron-callback.js keeps a cut-with-no-blocker at "passed" (the receiver's contract:
  // passed | failed | error, "we never fail a push for our own time-out"), so on THIS tree the
  // words carry it. Whether it should be "error" is open (see the commit message); not pinned.
  assert.match(payload(row7376()).summary, /Partial: 30 of 82 modules ran.*not a pass/);
});

test('7381 sentence says it blocked, never "none blocked"', () => {
  const s = partialSummaryOf(row7381()).sentence;
  assert.doesNotMatch(s, /none blocked/);
  assert.match(s, /a finding in them blocks/);
  const p = payload(row7381());
  assert.doesNotMatch(p.summary, /none blocked/);
  assert.match(p.summary, /1 blocking finding/);
});

test('7376 sentence says partial and not a pass', () => {
  const s = partialSummaryOf(row7376()).sentence;
  assert.match(s, /Partial: 30 of 82 modules ran and none blocked/);
  assert.match(s, /not a pass/);
  assert.match(payload(row7376()).summary, /Partial: 30 of 82/);
});

test('control: complete PASSED -> success / passed', () => {
  const r = result({ gateStatus: 'PASSED', ran: 82, intended: 82, deferred: 0 });
  assert.equal(toCommitState(r, 'strict'), 'success');
  assert.equal(payload(r).status, 'passed');
});

test('control: complete BLOCKED -> failure / failed', () => {
  const r = result({ gateStatus: 'BLOCKED', ran: 82, intended: 82, deferred: 0, findings: [blocker] });
  assert.equal(toCommitState(r, 'strict'), 'failure');
  assert.equal(payload(r).status, 'failed');
});
