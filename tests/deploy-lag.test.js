'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { readDeployLag, describe: verdict } = require('../src/core/deploy-lag');

const MAIN = 'c'.repeat(40);
const LIVE = 'a'.repeat(40);
const NOW = new Date('2026-11-24T10:00:00Z');
const minsAgo = (m) => new Date(NOW.getTime() - m * 60000).toISOString();

/** A stub fetch keyed by URL fragment; a value of null is a down endpoint. */
function stub({ live = { commit: LIVE }, main = { sha: MAIN }, runs }) {
  return async (url) => {
    const body = /platform-status/.test(url) ? live : /commits\/main/.test(url) ? main : runs;
    if (body === null) return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  };
}
const green = (m, name = 'CI — merge gate') => ({
  workflow_runs: [{ name, head_sha: MAIN, status: 'success', conclusion: 'success', updated_at: minsAgo(m) }],
});
const run = (o) => readDeployLag({ fetchImpl: stub(o), now: NOW, pat: '' });

describe('deploy lag verdict', () => {
  it('ok: live equals main', async () => {
    const r = await run({ live: { commit: MAIN }, runs: green(500) });
    assert.equal(r.state, 'ok');
    assert.equal(verdict(r).code, 0);
  });
  it('behind at 31 minutes, with minutes and both shas', async () => {
    const r = await run({ runs: green(31) });
    assert.equal(r.state, 'behind');
    assert.equal(r.behind_minutes, 31);
    const d = verdict(r);
    assert.equal(d.code, 1);
    assert.match(d.line, new RegExp(`${LIVE}.*${MAIN}`));
  });
  it('control: main green only 10 minutes ago is ok, not a false alarm', async () => {
    const r = await run({ runs: green(10) });
    assert.equal(r.state, 'ok');
    assert.equal(r.behind_minutes, 10);
  });
  it('control: a green run of another workflow does not start the clock', async () => {
    const r = await run({ runs: green(300, 'Precision corpus') });
    assert.equal(r.state, 'ok');
    assert.match(r.note, /no green merge-gate run/);
  });
  it('not_checked when the status endpoint is down, naming it', async () => {
    const r = await run({ live: null, runs: green(60) });
    assert.equal(r.state, 'not_checked');
    assert.match(r.reason, /platform-status/);
    assert.equal(verdict(r).code, 3);
  });
  it('not_checked when the Merjax endpoint is down, naming it', async () => {
    const r = await run({ main: null, runs: green(60) });
    assert.equal(r.state, 'not_checked');
    assert.match(r.reason, /Merjax main head/);
    assert.equal(verdict(r).code, 3);
  });
  it('not_checked when the runs list is down', async () => {
    const r = await run({ runs: null });
    assert.equal(r.state, 'not_checked');
    assert.match(r.reason, /Merjax CI runs/);
  });
});
