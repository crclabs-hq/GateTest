// A blocking verdict must name what blocks (Doctrine 1/6; KI #18): rule and file:line in the
// status description (GitHub and Merjax) and every blocker in the comment, capped at 10.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const lib = (f) => require(path.resolve(__dirname, '..', 'website', 'app', 'lib', f));
const { buildDescription, buildMarkdownComment } = lib('github-callback.js');
const { buildGluecronPayload } = lib('gluecron-callback.js');
const { computeGateVerdict } = lib('gate-verdict.js');

const SHA = 'a'.repeat(40);

function scan(n) {
  const findings = Array.from({ length: n }, (_, i) => ({
    id: `m:r${i}`, module: 'security', rule: `security:rule${i}`, severity: 'error', confidence: 1, blocking: true,
    file: `src/f${i}.js`, line: 10 + i, message: `message ${i}`, inDiff: true,
  }));
  return {
    status: 'complete', totalIssues: n, duration: 100, changedFiles: 1,
    modules: [{ name: 'security', status: n ? 'failed' : 'passed', issues: n, checks: [], details: [] }],
    findings, findingSummary: { duplicatesCollapsed: 0, hiddenLowConfidence: 0 },
  };
}
const RULE_AND_LOC = /security:rule\d src\/f\d\.js:\d+/;

describe('blocking verdict names the finding', () => {
  it('GitHub status description names the blockers (rule file:line) as far as 140 characters allow', () => {
    const d = buildDescription(scan(3), 'strict');
    assert.match(d, /security:rule0 src\/f0\.js:10, security:rule1 src\/f1\.js:11/);
    assert.ok(d.length <= 140);
  });
  it('Merjax summary and verdict reason carry rule and file:line', () => {
    const p = buildGluecronPayload({ repository: 'o/r', sha: SHA, scanResult: scan(1) });
    assert.equal(p.status, 'failed');
    assert.match(p.summary, /security:rule0 src\/f0\.js:10/);
    assert.match(computeGateVerdict(scan(1), 'strict').reason.slice(0, 140), /security:rule0 src\/f0\.js:10/);
  });
  it('comment lists each blocker with message, capped at 25 with +N more', () => {
    const md = buildMarkdownComment('o/r', SHA, scan(27), null, 'strict');
    const section = md.split('### Blocking')[1].split('###')[0];
    assert.equal((section.match(/\*\*security:rule\d+\*\*/g) || []).length, 25);
    assert.match(section, /message 0/);
    assert.match(section, /\+2 more \(full list in the scan report\)/);
  });
  it('a blocking verdict never renders without a rule and a location (any rendering)', () => {
    for (const n of [1, 2, 12]) {
      const r = scan(n);
      assert.equal(computeGateVerdict(r, 'strict').state, 'failure');
      assert.match(buildDescription(r, 'strict'), RULE_AND_LOC);
      assert.match(buildGluecronPayload({ repository: 'o/r', sha: SHA, scanResult: r }).summary, RULE_AND_LOC);
      assert.match(buildMarkdownComment('o/r', SHA, r, null, 'strict'), /### Blocking[\s\S]*security:rule0/);
    }
  });
  it('CONTROL: a passing verdict is unchanged and has no Blocking section', () => {
    const r = scan(0);
    assert.match(buildDescription(r, 'strict'), /^All 1 module passed/);
    assert.ok(!buildMarkdownComment('o/r', SHA, r, null, 'strict').includes('### Blocking'));
    assert.equal(buildGluecronPayload({ repository: 'o/r', sha: SHA, scanResult: r }).status, 'passed');
  });
});
