'use strict';

/**
 * One scan, one verdict: the commit status posted to a git host and the Merjax
 * verdict payload must agree on pass / fail / not-judged (Doctrine 1/4/6).
 * Before this, the Merjax tick route posted `verdict.state` raw, so a budget-cut
 * scan with nothing blocking got commit status "success" ("Partial ... this is
 * not a pass") while its payload said "error".
 *
 * Control pair: a complete clean scan still posts success / passed; a blocker
 * still posts failure / failed.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const { computeGateVerdict, commitStateOf } = require(lib('gate-verdict.js'));
const { toCommitState } = require(lib('github-callback.js'));
const { buildGluecronPayload } = require(lib('gluecron-callback.js'));

const full = () => ({
  status: 'complete', engine: 'cli', totalIssues: 0, duration: 100,
  modules: [{ name: 'lint', status: 'passed', checks: 3, issues: 0, duration: 5, details: [] }],
  engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null },
});
const cutMeta = { gateStatus: 'PARTIAL', deferred: [], budget: { seconds: 30, intended: 80, ran: 64, deferredCount: 16, deferred: [] } };
const finding = { module: 'security', rule: 'secret', severity: 'error', blocking: true, inDiff: true, file: 'src/a.js', line: 2, message: 'hard-coded secret' };
const withBlocker = (r) => ({
  ...r, totalIssues: 1,
  engineMeta: { ...(r.engineMeta || {}), gateStatus: 'BLOCKED' },
  modules: [{ name: 'security', status: 'failed', checks: 3, issues: 1, duration: 5, details: [] }],
  findings: [finding],
});

// state: what the host commit status must say; status: the Merjax payload
const TABLE = [
  ['clean, complete', full(), 'success', 'passed'],
  ['blocked', withBlocker(full()), 'failure', 'failed'],
  ['cut, no findings', { ...full(), engineMeta: cutMeta }, 'error', 'error'],
  ['cut, non-blocking findings', { ...full(), totalIssues: 2, engineMeta: cutMeta }, 'error', 'error'],
  ['cut, with a blocker', withBlocker({ ...full(), engineMeta: cutMeta }), 'failure', 'failed'],
  ['changed file unread', { ...full(), changedAllRead: false, changedUnread: { count: 1, paths: ['a.js'] } }, 'error', 'error'],
  ['changed set unknown', { ...full(), changedAllRead: null, changedSetUnknown: true }, 'error', 'error'],
  ['engine fallback', { ...full(), engine: 'runTier', engineMeta: undefined }, 'error', 'error'],
];

describe('commit state and Merjax payload status agree', () => {
  for (const [name, scan, state, status] of TABLE) {
    it(`${name}: commit ${state}, payload ${status}`, () => {
      const verdict = computeGateVerdict(scan, 'strict');
      assert.equal(commitStateOf(scan, verdict), state, 'the Merjax tick route call');
      assert.equal(toCommitState(scan, 'strict'), state, 'the GitHub path');
      assert.equal(buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult: scan }).status, status);
    });
  }

  it('the cut verdict.state stays success (other consumers), the commit state does not', () => {
    const scan = { ...full(), engineMeta: cutMeta };
    const verdict = computeGateVerdict(scan, 'strict');
    assert.equal(verdict.state, 'success');
    assert.notEqual(commitStateOf(scan, verdict), 'success');
  });

  it('the posted description for a cut leads with "not a pass" wording, within 140 characters', () => {
    const scan = { ...full(), engineMeta: cutMeta };
    const verdict = computeGateVerdict(scan, 'strict');
    const text = String(verdict.reason).slice(0, 140);
    assert.match(text, /not a pass/);
    assert.doesNotMatch(text, /success|passed/i);
  });

  it('the Merjax tick route posts the shared commit state, never verdict.state raw', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'website', 'app', 'api', 'scan', 'worker', 'tick', 'route.ts'), 'utf8');
    assert.match(src, /commitStateOf\(scanResult, verdict\)/);
    assert.doesNotMatch(src, /args\.sha,\s*verdict\.state/);
  });
});
