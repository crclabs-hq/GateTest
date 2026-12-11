'use strict';

// GT-F.266 / ADR-029: the git-host commit status carries the amber state on both hosts.
// GitHub statuses have no fifth state, so amber is `success` with words that say what was not checked.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const gh = require('../website/app/lib/github-callback.js');
const gl = require('../website/app/lib/gluecron-callback.js'); // retired-ok: existing compatibility filename
const { classifyHostedVerdict } = require('../src/core/hosted-amber-verdict');

const ok = (name) => ({ name, status: 'passed', issues: 0, checks: 1 });
const notChecked = (name) => ({ name, status: 'passed', issues: 0, checks: 0, notChecked: 'no network' });
const scan = (modules, extra = {}) => ({ totalIssues: 0, modules, ...extra });
const blocked = scan(
  [{ name: 'a', status: 'failed', issues: 1, checks: 1, details: [], findings: [{ severity: 'error', module: 'a', message: 'x', file: 'f', line: 1 }] }],
  { totalIssues: 1 },
);
const SHA = 'a'.repeat(40);
const payload = (scanResult) => gl.buildGluecronPayload({ repository: 'o/r', sha: SHA, scanResult }); // retired-ok: existing compatibility export name

describe('GT-F.266 commit status amber (GitHub + Merjax)', () => {
  it('control: a fully-checked pass stays a plain success with no not-checked words', () => {
    const r = scan([ok('a'), ok('b')]);
    assert.equal(gh.toCommitState(r, 'strict'), 'success');
    assert.match(gh.buildDescription(r, 'strict'), /^All 2 modules passed/);
    assert.doesNotMatch(gh.buildDescription(r, 'strict'), /not checked|◐/);
    const p = payload(r);
    assert.equal(p.status, 'passed');
    assert.doesNotMatch(p.summary, /not checked|not a full pass/i);
  });

  it('GitHub: a pass with a not-checked module is success with amber wording naming it', () => {
    const r = scan([ok('a'), notChecked('b')]);
    assert.equal(gh.toCommitState(r, 'strict'), 'success');
    const d = gh.buildDescription(r, 'strict');
    assert.match(d, /^◐ /);
    assert.match(d, /1 not checked/);
    assert.match(d, /b/);
    assert.doesNotMatch(d, /^All /);
    assert.ok(d.length <= 140);
  });

  it('Merjax: the same result is passed with "Passed, with 1 not checked" and the name', () => {
    const p = payload(scan([ok('a'), notChecked('b')]));
    assert.equal(p.status, 'passed');
    assert.match(p.summary, /^Passed, with 1 not checked/);
    assert.match(p.summary, /`b`/);
    assert.match(p.summary, /not a full pass/);
  });

  it('control: a block stays failure on both hosts, never amber', () => {
    assert.equal(gh.toCommitState(blocked, 'strict'), 'failure');
    assert.doesNotMatch(gh.buildDescription(blocked, 'strict'), /^◐/);
    assert.equal(payload(blocked).status, 'failed');
  });

  it('over-cap file read is never the plain "All N modules passed" on GitHub', () => {
    const r = scan([ok('a')], { coverageTruncated: true, filesAnalysed: 4000, filesInRepo: 5035 });
    const d = gh.buildDescription(r, 'strict');
    assert.doesNotMatch(d, /^All /);
  });

  it('paid over-cap scan names the unread files and offers the re-scan; unpaid does not', () => {
    const unreadFiles = [{ path: 'big/a.bin', reason: 'oversize' }, { path: 'big/b.txt', reason: 'oversize' }];
    const paid = classifyHostedVerdict({ blockingCount: 0, applicableChecks: 10, notCheckedItems: [], unreadFiles, isPaidScan: true });
    assert.equal(paid.tone, 'amber');
    assert.equal(paid.unreadFileCount, 2);
    assert.equal(paid.freeRescanOffered, true);
    const text = JSON.stringify(paid);
    assert.match(text, /big\/a\.bin/);
    assert.match(text, /big\/b\.txt/);
    const free = classifyHostedVerdict({ blockingCount: 0, applicableChecks: 10, notCheckedItems: [], unreadFiles, isPaidScan: false });
    assert.equal(free.tone, 'amber');
    assert.equal(free.freeRescanOffered, false);
  });
});
