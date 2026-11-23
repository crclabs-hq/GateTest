'use strict';

/**
 * A hosted scan that read 200 of 6512 files says so on every status the two
 * callbacks write (Doctrine 1: a clean pass on 3% of a repo is a false green),
 * and names why the whole-repository archive was not used. Each branch has a
 * control: the same result with full coverage keeps its old words.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const LIB = path.resolve(__dirname, '..', 'website', 'app', 'lib');
const { buildGluecronPayload } = require(path.join(LIB, 'gluecron-callback.js'));
const { buildDescription, buildMarkdownComment } = require(path.join(LIB, 'github-callback.js'));

const SHA = 'a'.repeat(40);
const REASON = 'archive request answered 404';
// What a page prints for it: the status only, never the fetch error's own text (not-checked-copy.js).
const SHOWN = 'the git host answered HTTP 404';
const PARTIAL = { coverageTruncated: true, filesAnalysed: 200, filesInRepo: 6512 };

function result(extra = {}) {
  return {
    status: 'complete', totalIssues: 0, duration: 100, engine: 'cli',
    modules: [{ name: 'm0', status: 'passed', checks: 1, issues: 0, duration: 1 }],
    findings: [], findingSummary: { total: 0, blocking: 0, softErrors: 0 },
    engineMeta: { gateStatus: 'PASSED', deferred: [] },
    ...extra,
  };
}
const cut = (status) => ({ engineMeta: { gateStatus: status, deferred: [], budget: { seconds: 240, intended: 4, ran: 1, deferredCount: 3, deferred: [] } } });
const withFinding = {
  totalIssues: 2,
  modules: [{ name: 'm0', status: 'failed', checks: 1, issues: 2, duration: 1 }],
};

describe('Merjax callback summary states partial coverage on every branch', () => {
  const cases = {
    'clean': result(PARTIAL),
    'time-cut clean': result({ ...PARTIAL, ...cut('PARTIAL') }),
    'time-cut with findings': result({ ...PARTIAL, ...cut('PARTIAL'), totalIssues: 1 }),
    'findings': result({ ...PARTIAL, ...withFinding }),
  };
  for (const [name, r] of Object.entries(cases)) {
    it(`${name}: 200 of 6512 files and the reason, never a bare pass`, () => {
      const p = buildGluecronPayload({ repository: 'o/r', sha: SHA, scanResult: { ...r, coverageReason: REASON } });
      assert.match(p.summary, /200 of 6512 files read/);
      assert.ok(p.summary.includes(SHOWN), p.summary);
      assert.doesNotMatch(p.summary, /\d modules? passed/);
    });
    it(`${name} (control: full coverage): no coverage words`, () => {
      const p = buildGluecronPayload({ repository: 'o/r', sha: SHA, scanResult: r });
      const full = buildGluecronPayload({ repository: 'o/r', sha: SHA, scanResult: { ...r, coverageTruncated: false, coverageReason: REASON } });
      assert.doesNotMatch(full.summary, /files read/);
      assert.doesNotMatch(full.summary, new RegExp(SHOWN));
      assert.ok(p.summary.length > full.summary.length);
    });
  }

  it('control: a fully read clean scan keeps "N modules passed, 0 issues"', () => {
    const p = buildGluecronPayload({ repository: 'o/r', sha: SHA, scanResult: result() });
    assert.strictEqual(p.summary, '1 module passed, 0 issues');
  });

  it('a truncated read without a reason still says partial', () => {
    const p = buildGluecronPayload({ repository: 'o/r', sha: SHA, scanResult: result(PARTIAL) });
    assert.match(p.summary, /200 of 6512 files read/);
  });
});

describe('GitHub callback names the real cause of a truncated read', () => {
  it('Coverage line cites the archive failure, not the file cap', () => {
    const body = buildMarkdownComment('o/r', 'abc1234def', result({ ...PARTIAL, coverageReason: REASON }), null, 'strict');
    assert.match(body, /\*\*Coverage:\*\* 200 of 6512 files analysed/);
    assert.ok(body.includes(SHOWN));
    assert.doesNotMatch(body, /over the per-scan file cap/);
  });

  it('control: no reason keeps the per-scan file cap wording', () => {
    const body = buildMarkdownComment('o/r', 'abc1234def', result(PARTIAL), null, 'strict');
    assert.match(body, /over the per-scan file cap/);
  });

  it('commit status says partial with the reason, within 140 characters', () => {
    const d = buildDescription(result({ ...PARTIAL, coverageReason: REASON }), 'strict');
    assert.match(d, /Partial: 200 of 6512 files read/);
    assert.ok(d.includes('404'), d);
    assert.ok(d.length <= 140);
    assert.doesNotMatch(d, /All \d+ module/);
  });

  it('commit status with a very long reason stays within 140 characters and says rest not checked', () => {
    const d = buildDescription(result({ ...PARTIAL, coverageReason: 'x'.repeat(500) }), 'strict');
    assert.ok(d.length <= 140);
    assert.match(d, /rest not checked/);
  });

  it('control: full coverage keeps "All N modules passed"', () => {
    assert.match(buildDescription(result(), 'strict'), /^All 1 module passed — 0 issues found/);
  });
});
