'use strict';

/**
 * A PR verdict is never a pass when a changed file was not read (Doctrine 6).
 * `changedAllRead` is set by scan-executor.ts (PR 9328): true = every changed path
 * read, false = at least one not, null = no base known. Merjax saw 4000 of 6767
 * files read and "passed"; Tallrig 4000 of 8219. Controls: a fully read diff in a
 * capped tree stays green, no base is unchanged, a real blocker stays failed.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { computeGateVerdict, incompleteRun } = require(path.join(root, 'website/app/lib/gate-verdict.js'));
const { buildGluecronPayload } = require(path.join(root, 'website/app/lib/gluecron-callback.js'));
const { toCommitState } = require(path.join(root, 'website/app/lib/github-callback.js'));

const blocker = { module: 'secrets', rule: 'secrets:key', file: 'a.js', line: 3, message: 'key', blocking: true, inDiff: true, severity: 'error' };

// A production-shaped capped read: 4000 of 6767 files, complete engine, no budget cut.
function capped(changedAllRead, findings = []) {
  return {
    status: 'complete', modules: Array.from({ length: 49 }, (_, i) => ({ name: `m${i}`, status: 'passed' })),
    totalIssues: findings.length, findings,
    coverageTruncated: true, filesAnalysed: 4000, filesInRepo: 6767,
    findingSummary: { total: findings.length }, changedFiles: 12, changedAllRead, baseRef: 'b'.repeat(40),
    engineMeta: { gateStatus: findings.length ? 'BLOCKED' : 'PASSED' },
  };
}
const payload = (r) => buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), ref: 'refs/pull/1/head', scanResult: r });

test('changedAllRead false, no blocker: error on both hosts, summary says a changed file was not read', () => {
  const r = capped(false);
  assert.equal(toCommitState(r, 'strict'), 'error');
  const p = payload(r);
  assert.equal(p.status, 'error');
  assert.match(p.summary, /file changed in this PR was not read.*not a pass/);
  assert.doesNotMatch(p.summary, /modules passed/);
  assert.equal(incompleteRun(r, computeGateVerdict(r, 'strict')).kind, 'unread-changed');
});

test('control: changedAllRead true with a 4000-of-6767 read stays a pass', () => {
  const r = capped(true);
  assert.equal(toCommitState(r, 'strict'), 'success');
  const p = payload(r);
  assert.equal(p.status, 'passed');
  assert.match(p.summary, /4000 of 6767 files read/);
  assert.equal(incompleteRun(r, computeGateVerdict(r, 'strict')), null);
});

test('control: changedAllRead null (no base) is unchanged: a capped read still passes with its coverage sentence', () => {
  const r = capped(null);
  assert.equal(toCommitState(r, 'strict'), 'success');
  const p = payload(r);
  assert.equal(p.status, 'passed');
  assert.match(p.summary, /4000 of 6767 files read/);
  const absent = capped(undefined);
  delete absent.changedAllRead;
  assert.equal(toCommitState(absent, 'strict'), 'success');
});

test('changedAllRead false with a blocker in the change stays failed', () => {
  const r = capped(false, [blocker]);
  assert.equal(toCommitState(r, 'strict'), 'failure');
  const p = payload(r);
  assert.equal(p.status, 'failed');
  assert.match(p.summary, /secrets:key/);
});
