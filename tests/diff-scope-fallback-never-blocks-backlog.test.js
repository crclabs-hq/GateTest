'use strict';
/**
 * (The one_hop_too_large fallback is gone: an over-limit one-hop set is bounded, see bounded-neighbour-scope.test.js.
 * The reason string below is now a fallback that still exists.)
 * A scan whose diff scope fell back to the whole repository never fails a change on the standing backlog.
 *
 * Control pairs:
 *   fallback, attributed, only pre-existing blockers   not failed    | fallback, attributed, a blocker in the diff   failed
 *   fallback, base unknown (unattributed), blockers     error         | no fallback, base unknown, blockers           failed (whole repo enforced, unchanged)
 *   normal diff-scoped scan, pre-existing blockers      passed        | normal diff-scoped scan, in-diff blocker      failed
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildGluecronPayload } = require('../website/app/lib/gluecron-callback.js');
const { computeGateVerdict } = require('../website/app/lib/gate-verdict.js');

const finding = (i, over = {}) => ({ module: 'security', rule: `r${i}`, file: `src/old${i}.js`, line: 1, blocking: true, severity: 'error', ...over });
function result({ findings, changedFiles = 17, fallback = 'the change deletes or renames files' }) {
  return {
    status: 'complete', modules: [{ name: 'security', status: 'passed' }], totalIssues: findings.length,
    findings, findingSummary: { blocking: findings.filter((f) => f.blocking).length },
    changedFiles, engineMeta: { gateStatus: 'BLOCKED', ...(fallback ? { diffScopeFallback: fallback } : {}) },
  };
}
const backlog = Array.from({ length: 108 }, (_, i) => finding(i, { inDiff: false, inChangedFile: i < 3 }));
const newOne = finding(900, { file: 'src/a.js', inDiff: true, inChangedFile: true });
const payload = (r) => buildGluecronPayload({ repository: 'o/r', sha: 'x', ref: 'refs/heads/f', scanResult: r });

describe('fallback scans never fail on the backlog', () => {
  it('attributed fallback, only pre-existing blockers: not failed', () => {
    assert.notEqual(payload(result({ findings: backlog })).status, 'failed');
  });
  it('control: attributed fallback with a blocker in the diff fails, naming it', () => {
    const p = payload(result({ findings: [...backlog, newOne] }));
    assert.equal(p.status, 'failed');
    assert.equal(p.blockingInChange.total, 1);
  });
  it('unattributed fallback (no base attribution): error, says the scope fell back, never failed', () => {
    const noInDiff = backlog.map(({ inDiff, inChangedFile, ...f }) => f);
    for (const changedFiles of [null, undefined]) {
      const v = computeGateVerdict(result({ findings: noInDiff, changedFiles }), 'strict');
      assert.equal(v.state, 'error');
      assert.match(v.reason, /diff scope fell back.*the change deletes or renames files/);
      assert.match(v.reason, /not a pass, not a block/);
      const p = payload(result({ findings: noInDiff, changedFiles }));
      assert.equal(p.status, 'error');
      assert.match(p.summary, /fell back/);
    }
  });
  it('control: the same unattributed result with no fallback still enforces the whole repo', () => {
    const noInDiff = backlog.map(({ inDiff, inChangedFile, ...f }) => f);
    const v = computeGateVerdict(result({ findings: noInDiff, changedFiles: null, fallback: '' }), 'strict');
    assert.equal(v.state, 'failure');
  });
  it('a normal diff-scoped scan is unchanged: backlog passes, an in-diff blocker fails', () => {
    assert.equal(computeGateVerdict(result({ findings: backlog, fallback: '' }), 'strict').state, 'success');
    assert.equal(computeGateVerdict(result({ findings: [...backlog, newOne], fallback: '' }), 'strict').state, 'failure');
  });
  it('the engine-only path (no finding list) with a fallback and a BLOCKED gate is error too', () => {
    const r = { status: 'complete', modules: [], totalIssues: 0, engineMeta: { gateStatus: 'BLOCKED', diffScopeFallback: 'no base commit' } };
    assert.equal(computeGateVerdict(r, 'strict').state, 'error');
    delete r.engineMeta.diffScopeFallback;
    assert.equal(computeGateVerdict(r, 'strict').state, 'failure');
  });
});
