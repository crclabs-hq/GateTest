'use strict';
// GT-F.30 — medic proof harness. Control pairs: unreadable logs are never ok;
// readable ones are. The live-shape fixture (failedSteps/testFailures/tail,
// no jobs array) documents what the run-log reader must parse.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const ciRun = require('../website/app/lib/heal/ci-run');
const { runProof, logsStep, exitCodeOf } = require('../scripts/ops/medic-proof');

const board = [{ id: 'ci:main-red', verdict: 'pass' }];
const fetcher = (map) => async (url) => {
  const hit = Object.entries(map).find(([k]) => url.endsWith(k));
  if (!hit) throw new Error('unreachable');
  return hit[1];
};
const good = {
  '/api/medic/status': { status: 200, body: { board, fixer: false } },
  '/api/medic/heartbeat': { status: 200, body: { status: 'fresh' } },
};
const jobsLogs = { jobs: [{ name: 'gate', conclusion: 'failure', logs: 'boom', steps: [{ name: 'tests', conclusion: 'failure' }] }] };

describe('medic-proof', () => {
  it('all steps ok on a readable platform and logs', async () => {
    const r = await runProof({ baseUrl: 'http://x/', token: 't', logsAnswer: jobsLogs, fetcher: fetcher(good) });
    assert.equal(r.ok, true);
    assert.equal(exitCodeOf(r), 0);
  });
  it('missing token and missing logs are not_checked, never ok', async () => {
    const r = await runProof({ baseUrl: 'http://x', fetcher: fetcher(good) });
    assert.equal(r.ok, false);
    assert.equal(r.steps.find((s) => s.id === 'board-ci-main-red').status, 'not_checked');
    assert.equal(r.steps.find((s) => s.id === 'run-logs-shape').status, 'not_checked');
    assert.equal(exitCodeOf(r), 3);
  });
  it('unreachable host is not_checked on every network step', async () => {
    const r = await runProof({ baseUrl: 'http://x', token: 't', fetcher: fetcher({}) });
    assert.ok(r.steps.filter((s) => s.id !== 'run-logs-shape').every((s) => s.status === 'not_checked'));
  });
  it('stale heartbeat and a board without the case fail', async () => {
    const r = await runProof({
      baseUrl: 'http://x', token: 't', logsAnswer: jobsLogs,
      fetcher: fetcher({ '/api/medic/status': { status: 200, body: { board: [], fixer: true } }, '/api/medic/heartbeat': { status: 503, body: { status: 'stale' } } }),
    });
    assert.equal(r.steps.find((s) => s.id === 'board-ci-main-red').status, 'failed');
    assert.equal(r.steps.find((s) => s.id === 'heartbeat').status, 'failed');
    assert.equal(exitCodeOf(r), 1);
  });
  it('unknown-shape logs answer is failed, never ok', () => {
    for (const bad of [null, 'zip', { nothing: true }, []]) assert.equal(logsStep(bad).status, 'failed');
  });
  it('live-shape logs (failedSteps/testFailures/tail) are parsed by the reader', () => {
    const live = { failedSteps: ['tests'], testFailures: ['a.test.js'], tail: ['line1', 'line2'] };
    assert.equal(logsStep(live).status, 'ok');
  });
  it('reader: live shape parsed with log text; snake_case too; unknown shape not ok', () => {
    const live = ciRun.logsFromAnswer({ failedSteps: ['tests'], testFailures: ['a.test.js'], tail: ['l1'] });
    assert.equal(live.ok, true);
    assert.deepEqual(live.failedSteps, ['tests']);
    assert.match(live.log, /a\.test\.js/);
    assert.equal(ciRun.logsFromAnswer({ failed_steps: ['x'] }).ok, true);
    assert.equal(ciRun.logsFromAnswer({ nothing: true }).ok, false);
    assert.equal(ciRun.logsFromAnswer({ raw: 'PK' }).ok, false);
  });
});
