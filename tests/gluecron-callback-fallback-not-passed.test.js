'use strict';

/**
 * Doctrine 1/6: a scan that checked a subset of the modules (the in-memory
 * engine fallback, a budget cut) never reaches Merjax's merge gate as
 * status "passed". The receiver reads "error" as could-not-judge (stored
 * blocked, no repair, asked again); it has no not-checked value, and "failed"
 * would punish a customer's push for our own outage.
 *
 * Control pair: the quiet side is the full-engine clean scan (still "passed")
 * and a fallback with a real blocking finding (still "failed").
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildGluecronPayload } = require('../website/app/lib/gluecron-callback');

const full = () => ({
  status: 'complete', engine: 'cli', totalIssues: 0, duration: 100,
  modules: [{ name: 'lint', status: 'passed', checks: 3, issues: 0, duration: 5, details: [] }],
  engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null },
});
const fallback = () => ({ ...full(), engine: 'runTier', engineMeta: undefined });
const cut = () => ({
  ...full(),
  engineMeta: { gateStatus: 'PARTIAL', deferred: [], budget: { seconds: 30, intended: 4, ran: 1, deferredCount: 3 } },
});
const blocking = (r) => ({
  ...r,
  totalIssues: 1,
  modules: [{ name: 'security', status: 'failed', checks: 3, issues: 1, duration: 5, details: [] }],
  findings: [{ module: 'security', rule: 'secret', severity: 'error', blocking: true, inDiff: true, file: 'src/a.js', line: 2, message: 'hard-coded secret' }],
});
const build = (scanResult) => buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult });

describe('Merjax payload: a partial scan is never "passed"', () => {
  it('engine fallback, 0 issues: status error, summary says partial', () => {
    const p = build(fallback());
    assert.equal(p.status, 'error');
    assert.match(p.summary, /Partial scan, not a pass/);
  });
  it('engine fallback with non-blocking issues: status error', () => {
    const p = build({ ...fallback(), totalIssues: 2 });
    assert.equal(p.status, 'error');
    assert.match(p.summary, /Partial scan, not a pass/);
  });
  it('budget cut, 0 issues: status error, summary says partial', () => {
    const p = build(cut());
    assert.equal(p.status, 'error');
    assert.match(p.summary, /Partial/);
  });
  it('CONTROL: a full-engine clean scan is still "passed"', () => {
    const p = build(full());
    assert.equal(p.status, 'passed');
    assert.equal(p.summary, '1 module passed, 0 issues');
  });
  it('CONTROL: a fallback with a blocking finding is still "failed"', () => {
    assert.equal(build(blocking(fallback())).status, 'failed');
  });
});
