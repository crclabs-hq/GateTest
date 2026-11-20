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

// KI 176 follow-up (GT-F.225): the sentence names how many files and which.
function cappedUnread(count, paths) {
  const r = capped(false);
  r.changedUnread = { count, paths };
  return r;
}
const unreadText = (r) => incompleteRun(r, computeGateVerdict(r, 'strict')).sentence;

test('unread count 3 with paths: names 3 and the paths, error on both hosts', () => {
  const r = cappedUnread(3, ['a.js', 'b.js', 'c.js']);
  assert.equal(unreadText(r), 'Not judged: 3 files changed in this PR were not read (the scan file cap): a.js, b.js, c.js. This is not a pass for the change.');
  assert.equal(toCommitState(r, 'strict'), 'error');
  const p = payload(r);
  assert.equal(p.status, 'error');
  assert.match(p.summary, /3 files changed in this PR were not read.*a\.js, b\.js, c\.js/);
});

test('unread count 8: five paths named plus +3 more', () => {
  const paths = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((x) => `${x}.js`);
  const s = unreadText(cappedUnread(8, paths));
  assert.match(s, /8 files changed in this PR were not read/);
  assert.match(s, /: a\.js, b\.js, c\.js, d\.js, e\.js \+3 more\./);
  assert.doesNotMatch(s, /f\.js/);
});

test('count 1 reads in the singular', () => {
  assert.match(unreadText(cappedUnread(1, ['a.js'])), /^Not judged: 1 file changed in this PR was not read .*: a\.js\./);
});

test('count null (head cut at the wide cap): "at least one" wording, no number', () => {
  const r = cappedUnread(null, ['a.js']);
  const s = unreadText(r);
  assert.match(s, /at least one file changed in this PR was not read/);
  assert.doesNotMatch(s, /\d/);
  assert.equal(toCommitState(r, 'strict'), 'error');
  assert.equal(payload(r).status, 'error');
});

test('control: changedAllRead true carries no unread sentence and passes unchanged', () => {
  const r = capped(true);
  r.changedUnread = { count: 3, paths: ['a.js'] }; // stale field must not matter
  assert.equal(incompleteRun(r, computeGateVerdict(r, 'strict')), null);
  assert.equal(toCommitState(r, 'strict'), 'success');
  assert.equal(payload(r).status, 'passed');
});

// Paths are the customer's text: one line each, no markdown, bounded; a plain path is untouched.
test('a path with a newline and markdown is flattened before it reaches the summary', () => {
  const r = cappedUnread(2, ['evil\n## pwn/**x**.js', `${'d/'.repeat(80)}long.js`]);
  const s = unreadText(r);
  assert.doesNotMatch(s, /\n/);
  assert.doesNotMatch(s, /\*\*|##\s*pwn\/\*/);
  assert.match(s, /evil ## pwn\/x\.js/);
  assert.match(s, /…/);
  const p = payload(r);
  assert.doesNotMatch(p.summary, /\n## pwn/);
});

test('control: an ordinary nested path is named exactly as written', () => {
  assert.match(unreadText(cappedUnread(1, ['src/app/page-1.tsx'])), /: src\/app\/page-1\.tsx\./);
});

test('the sentence names no cap size (it lives in scan-executor.ts and differs by tier)', () => {
  assert.doesNotMatch(unreadText(cappedUnread(3, ['a.js', 'b.js', 'c.js'])), /\d,?\d{3}-file/);
});

test('Unicode line separators (U+0085, U+2028, U+2029) are flattened too', () => {
  const s = unreadText(cappedUnread(1, ['a\u2028b\u2029c\u0085d.js']));
  assert.doesNotMatch(s, /[\u0085\u2028\u2029]/);
  assert.match(s, /: a b c d\.js\./);
});
