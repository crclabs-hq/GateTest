'use strict';

// PR 7014's review (2026-10-25): ceiling = count, no headroom. When the JSON
// report could not be read, a ceiling used to be judged on "count every
// blocking finding" — live advisories and environment findings included. With
// zero headroom that turns nest (2 live), apollo-server (3 live) and gin (1
// environment finding) red with "Fix the rule — do not raise the ceiling", a
// rule nobody can find. Floors already said NOT CHECKED here; ceilings now do
// too: "could not be measured — NOT CHECKED: report unreadable", which keeps
// the nightly red (precision-verdict treats it as NOT CHECKED) without a
// wrong count and a wrong instruction.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { judgeRepo, readFindings } = require('../scripts/real-world-precision');
const { verdict, render } = require('../scripts/ops/precision-verdict');

const live = (n) => Array.from({ length: n }, (_, i) => ({ module: 'security', name: `npm-audit:pkg-${i}`, severity: 'error', confidence: 1 }));

describe('readFindings — a report that cannot be read is null, never "no findings"', () => {
  let dir;
  const reportFile = () => path.join(dir, '.gatetest', 'reports', 'gatetest-report-latest.json');
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rw-unreadable-'));
    fs.mkdirSync(path.dirname(reportFile()), { recursive: true });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('control: a whole report is read', () => {
    fs.writeFileSync(reportFile(), JSON.stringify({ results: [{ module: 'security', checks: live(2) }] }));
    assert.equal(readFindings(dir).length, 2);
  });
  it('a truncated report (the build disk filled mid-write) → null', () => {
    const whole = JSON.stringify({ results: [{ module: 'security', checks: live(2) }] });
    fs.writeFileSync(reportFile(), whole.slice(0, Math.floor(whole.length / 2)));
    assert.equal(readFindings(dir), null);
  });
  it('a corrupted report (bytes that are not JSON) → null', () => {
    fs.writeFileSync(reportFile(), Buffer.from([0x7b, 0x00, 0xff, 0xfe, 0x22]));
    assert.equal(readFindings(dir), null);
  });
  it('an empty report (zero bytes) → null', () => {
    fs.writeFileSync(reportFile(), '');
    assert.equal(readFindings(dir), null);
  });
  it('no report at all → null', () => {
    assert.equal(readFindings(dir), null);
  });
});

describe('judgeRepo — a ceiling on an unreadable report is NOT CHECKED, not a rule over-firing', () => {
  // The three repos the review named, at their 2026-10-25 ceilings (0), with
  // the blocking counts the summary line prints when every finding is a
  // live advisory or the environment finding.
  const cases = [
    { repo: { name: 'nest', maxBlocking: 0 }, blocking: 2 },
    { repo: { name: 'apollo-server', maxBlocking: 0 }, blocking: 3 },
    { repo: { name: 'gin', maxBlocking: 0 }, blocking: 1 },
  ];
  for (const { repo, blocking } of cases) {
    it(`${repo.name}: ${blocking} blocking with no readable report → unjudged, not ok, "NOT CHECKED: report unreadable"`, () => {
      const v = judgeRepo(repo, { blocking, findings: null });
      assert.equal(v.unjudged, true, 'not a measured row: no ratchet and no public table is written from it');
      assert.equal(v.ok, false, 'never a pass');
      assert.match(v.failure, new RegExp(`^${repo.name}: could not be measured — NOT CHECKED: report unreadable — the ceiling cannot be judged: `));
      assert.doesNotMatch(v.failure, /Fix the rule|over-firing|blocking findings, ceiling is/, 'no rule fired; do not send anyone looking for one');
    });
  }

  it('also when the count is UNDER the ceiling: an unread report is not a measurement either way', () => {
    const v = judgeRepo({ name: 'hono', maxBlocking: 6 }, { blocking: 2, findings: null });
    assert.equal(v.unjudged, true);
    assert.equal(v.ok, false);
  });

  it('control: the same counts with the report READ split out the live and environment findings and pass', () => {
    const nest = judgeRepo({ name: 'nest', maxBlocking: 0 }, { blocking: 2, findings: [{ rule: 'security:npm-audit:a', confidence: 1 }, { rule: 'security:npm-audit:b', confidence: 1 }] });
    assert.deepEqual([nest.unjudged, nest.ok, nest.blocking, nest.live], [false, true, 0, 2]);
    const gin = judgeRepo({ name: 'gin', maxBlocking: 0 }, { blocking: 1, findings: [{ rule: 'unit-tests:run', confidence: 1 }] });
    assert.deepEqual([gin.unjudged, gin.ok, gin.blocking, gin.environment], [false, true, 0, 1]);
  });

  it('control: a real over-firing on a readable report still FAILS with the rule message', () => {
    const v = judgeRepo({ name: 'laravel', maxBlocking: 0 }, { blocking: 1, findings: [{ rule: 'security:eval', confidence: 1 }] });
    assert.equal(v.unjudged, false);
    assert.equal(v.ok, false);
    assert.match(v.failure, /^laravel: 1 blocking findings, ceiling is 0\. .*Fix the rule/);
  });
});

describe('the nightly verdict stays RED on a ceiling the shard could not judge', () => {
  it('the failure line the shard records is NOT CHECKED with its reason, and the run is red', () => {
    const v0 = judgeRepo({ name: 'nest', maxBlocking: 0 }, { blocking: 2, findings: null });
    const manifest = { repos: [
      { name: 'express', sha: 'aaaa1111', maxBlocking: 0 },
      { name: 'nest', sha: 'dddd4444', maxBlocking: 0 },
    ] };
    const shard = { file: 'shard-1.json', json: {
      shard: { index: 1, of: 1 }, expected: ['express', 'nest'],
      repos: [{ name: 'express', sha: 'aaaa1111', blocking: 0, ok: true, liveAdvisories: 0, environmentFindings: 0, ceiling: 0 }],
      failures: [v0.failure], complete: true,
    } };
    const v = verdict({ manifest, shards: [shard] });
    assert.equal(v.ok, false);
    assert.deepEqual(v.failures, [], 'not a FAIL: nothing was measured over its ceiling');
    assert.equal(v.counts.notChecked, 1);
    assert.match(v.notChecked[0], /^repo: nest was not measured by any shard — shard-1\.json: could not be measured — NOT CHECKED: report unreadable/);
    assert.deepEqual(v.problems, [], 'complete: true stays consistent — nest is accounted for in failures');
    assert.match(render(v), /PRECISION VERDICT: RED — 0 FAIL, 1 NOT CHECKED/);
  });
});
