// A hosted block lists every blocker in the change, on the callback payload and in the
// verdict text, never one finding and never a finding outside the change.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const lib = (f) => require(path.resolve(__dirname, '..', 'website', 'app', 'lib', f));
const { buildDescription, buildMarkdownComment } = lib('github-callback.js');
const { buildGluecronPayload } = lib('gluecron-callback.js');
const { inChangeBlockersOf } = lib('gate-verdict.js');

const SHA = 'a'.repeat(40);
const finding = (i, over = {}) => ({
  id: `m:r${i}`, module: 'nPlusOne', rule: `n-plus-one:r${i}`, severity: 'error', confidence: 1, blocking: true,
  file: `src/f${String(i).padStart(2, '0')}.ts`, line: 100 + i, message: `message ${i}\nsecond line`, inDiff: true,
  ignoreLine: `nPlusOne:n-plus-one:r${i}@src/f${String(i).padStart(2, '0')}.ts`, evidence: 'SECRET-EVIDENCE', ...over,
});
function scan(inChange, outside) {
  const findings = [
    ...Array.from({ length: outside }, (_, i) => finding(500 + i, { inDiff: false, file: `old/o${i}.ts` })),
    ...Array.from({ length: inChange }, (_, i) => finding(inChange - i)),
  ];
  return {
    status: 'complete', totalIssues: findings.length, duration: 5, changedFiles: 3,
    modules: [{ name: 'nPlusOne', status: findings.length ? 'failed' : 'passed', issues: findings.length, checks: [], details: [] }],
    findings, findingSummary: { duplicatesCollapsed: 0, hiddenLowConfidence: 0 },
  };
}
const payload = (r) => buildGluecronPayload({ repository: 'o/r', sha: SHA, scanResult: r });

describe('in-change blockers are listed', () => {
  it('3 in-change + many outside: payload lists exactly the 3, sorted, with ignore lines; text names all 3', () => {
    const r = scan(3, 40);
    const b = payload(r).blockingInChange;
    assert.deepStrictEqual([b.total, b.shown, b.truncated], [3, 3, false]);
    assert.deepStrictEqual(b.findings.map((f) => f.file), ['src/f01.ts', 'src/f02.ts', 'src/f03.ts']);
    assert.ok(b.findings.every((f) => f.ignoreLine && f.message === `message ${f.line - 100} second line`));
    assert.ok(!JSON.stringify(b).includes('old/'), 'an out-of-change blocker never appears');
    assert.ok(!JSON.stringify(b).includes('SECRET-EVIDENCE'), 'no evidence');
    const d = buildDescription(r, 'strict');
    assert.ok(d.length <= 140);
    for (const n of ['f01.ts:101', 'f02.ts:102', 'f03.ts:103']) assert.ok(payload(r).summary.includes(n), n);
    const md = buildMarkdownComment('o/r', SHA, r, null, 'strict');
    for (const n of ['r1', 'r2', 'r3']) assert.match(md, new RegExp(`n-plus-one:${n}\\*\\*`));
    assert.ok(!md.split('### Blocking')[1].split('###')[0].includes('old/o0.ts'), 'pre-existing findings are not in the Blocking section');
  });
  it('30 in-change: 25 listed, truncated, total 30 stated; text says +N more', () => {
    const r = scan(30, 0);
    const b = payload(r).blockingInChange;
    assert.deepStrictEqual([b.total, b.shown, b.truncated, b.findings.length], [30, 25, true, 25]);
    assert.match(payload(r).summary, /\+\d+ more \(full list in the scan report\)/);
    assert.match(buildMarkdownComment('o/r', SHA, r, null, 'strict'), /\+5 more \(full list in the scan report\)/);
    assert.ok(buildDescription(r, 'strict').length <= 140);
  });
  it('CONTROL: clean result and out-of-change-only result list nothing', () => {
    for (const r of [scan(0, 0), scan(0, 4)]) {
      assert.ok(!('blockingInChange' in payload(r)), 'no in-change blocker, no field');
    }
    assert.deepStrictEqual(inChangeBlockersOf(null).findings, []);
  });
  it('the payload shape is pinned by docs/contracts/verdict-blocking-in-change.v1.json', () => {
    const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'contracts', 'verdict-blocking-in-change.v1.json'), 'utf8'));
    assert.strictEqual(fx.contract, 'verdict-blocking-in-change.v1');
    assert.ok(fx.additive && fx.field === 'blockingInChange');
    assert.deepStrictEqual(payload(scan(2, 3)).blockingInChange, fx.example);
  });
});
