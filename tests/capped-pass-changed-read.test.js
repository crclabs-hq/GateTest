'use strict';

/**
 * A capped read that proved every text file the change touched was read says so
 * (`changedAllRead === true`), on the verdict reason, the Merjax summary and the
 * GitHub status line and comment. The wording has one home (CHANGED_READ_CLAUSE in
 * gate-verdict.js). Controls: undefined adds nothing, an uncapped scan keeps its
 * old words, `false` stays "Not judged" and never claims the files were read.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const LIB = path.resolve(__dirname, '..', 'website', 'app', 'lib');
const { computeGateVerdict, CHANGED_READ_CLAUSE, CHANGED_READ_CLAUSE_UNDER_LIMIT } = require(path.join(LIB, 'gate-verdict.js'));
const { buildGluecronPayload } = require(path.join(LIB, 'gluecron-callback.js'));
const { buildDescription, buildMarkdownComment } = require(path.join(LIB, 'github-callback.js'));

const SHA = 'a'.repeat(40);
const CAP = { coverageTruncated: true, filesAnalysed: 4000, filesInRepo: 8252 };

function result(extra = {}) {
  return {
    status: 'complete', totalIssues: 0, duration: 100, engine: 'cli',
    modules: [{ name: 'm0', status: 'passed', checks: 1, issues: 0, duration: 1 }],
    findings: [], findingSummary: { total: 0, blocking: 0, softErrors: 0 },
    engineMeta: { gateStatus: 'PASSED', deferred: [] },
    ...extra,
  };
}

function surfaces(r) {
  const v = computeGateVerdict(r, 'pr');
  return {
    reason: v.reason,
    merjax: buildGluecronPayload({ repository: 'o/r', sha: SHA, scanResult: r }).summary,
    ghLine: buildDescription(r, 'pr'),
    ghComment: buildMarkdownComment('o/r', SHA, r, 'https://x', 'pr'),
  };
}

describe('capped pass: the clause follows what was really read', () => {
  const run = (unreadFiles) => surfaces(result({ ...CAP, changedAllRead: true, unreadFiles }));
  const KEYS = ['reason', 'merjax', 'ghLine', 'ghComment'];
  it('(a) an oversize text file in the tree: the qualified clause on every surface, never the full one', () => {
    const s = run({ binary: 0, oversize: 1, unspecified: 0 });
    for (const k of KEYS) {
      assert.ok(String(s[k]).includes(CHANGED_READ_CLAUSE_UNDER_LIMIT), k);
      assert.ok(!String(s[k]).includes(CHANGED_READ_CLAUSE), k);
    }
  });
  it('(a2) unspecified unread files qualify it too', () => {
    assert.ok(run({ binary: 0, oversize: 0, unspecified: 3 }).merjax.includes(CHANGED_READ_CLAUSE_UNDER_LIMIT));
  });
  it('(b) unreadFiles null: the full clause', () => {
    const s = run(null);
    for (const k of KEYS) assert.ok(String(s[k]).includes(CHANGED_READ_CLAUSE), k);
  });
  it('(c) binary files only: the full clause (binary is not text)', () => {
    const s = run({ binary: 2, oversize: 0, unspecified: 0 });
    for (const k of KEYS) assert.ok(String(s[k]).includes(CHANGED_READ_CLAUSE), k);
  });
  it('the scan-executor warning routes through the same helper', () => {
    const src = require('fs').readFileSync(path.join(LIB, 'scan-executor.ts'), 'utf8');
    assert.match(src, /changedReadClauseFor\(loaded\.unreadFiles\)/);
    assert.doesNotMatch(src, /with every text file this change touched among them/);
  });
});

describe('capped pass names the changed-file read', () => {
  it('wording: count first, then the clause, then the verdict scope', () => {
    const s = surfaces(result({ ...CAP, changedAllRead: true }));
    assert.match(s.merjax, /4000 of 8252 files read, including every text file this change touched — a verdict on those files; checks that a file, entry or route is missing were not made/);
    assert.match(s.ghLine, /Partial: 4000 of 8252 files read, including every text file this change touched; rest not checked/);
    assert.match(String(s.ghComment), /4000 of 8252 files analysed, including every text file this change touched — /);
  });
  it('GitHub status line fits 140 characters at a 5-digit/5-digit count', () => {
    const big = { coverageTruncated: true, filesAnalysed: 10000, filesInRepo: 99999, changedAllRead: true, coverageReason: 'archive request answered 404 '.repeat(5), unreadFiles: { binary: 0, oversize: 1, unspecified: 0 } };
    const line = buildDescription(result(big), 'pr');
    assert.ok(line.length <= 140, `${line.length}: ${line}`);
    assert.ok(line.includes('10000 of 99999 files read, including every changed text file under the per-file read limit'), line);
  });
  it('capped + true: the clause is on every surface', () => {
    const s = surfaces(result({ ...CAP, changedAllRead: true }));
    assert.ok(s.reason.includes(CHANGED_READ_CLAUSE), s.reason);
    assert.ok(s.merjax.includes(CHANGED_READ_CLAUSE), s.merjax);
    assert.ok(s.ghLine.includes(CHANGED_READ_CLAUSE), s.ghLine);
    assert.ok(String(s.ghComment).includes(CHANGED_READ_CLAUSE), 'comment');
  });
  it('capped + undefined: no clause', () => {
    const s = surfaces(result({ ...CAP }));
    for (const k of ['reason', 'merjax', 'ghLine', 'ghComment']) assert.ok(!String(s[k]).includes(CHANGED_READ_CLAUSE), k);
    assert.match(s.merjax, /4000 of 8252 files read/);
  });
  it('uncapped + true: no coverage sentence at all', () => {
    const s = surfaces(result({ changedAllRead: true }));
    for (const k of ['reason', 'merjax', 'ghLine', 'ghComment']) assert.ok(!String(s[k]).includes(CHANGED_READ_CLAUSE), k);
    assert.doesNotMatch(s.merjax, /files read/);
  });
  it('capped + false: still Not judged, no false "every file read"', () => {
    const s = surfaces(result({ ...CAP, changedAllRead: false }));
    for (const k of ['reason', 'merjax', 'ghLine', 'ghComment']) assert.ok(!String(s[k]).includes(CHANGED_READ_CLAUSE), k);
    assert.match(s.reason, /Not judged|not judged/i);
  });
});
