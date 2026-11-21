'use strict';
// A Merjax re-request (attempt 2+, no pullRequestNumber) for a head already scanned as a PR keeps that
// PR number (measured 2026-11-21: Tallrig PR 9604, row 8283 had it, re-request rows 8582/8663 had NULL).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { processPushEvent } = require('../website/app/lib/events-push.js');
const { findPullRequestForHead } = require('../website/app/lib/scan-pr-lookup.js');

const SECRET = 'test-emitter-secret-0123456789abcdef';
const SHA = 'a'.repeat(40);
const body = (over = {}) => ({
  eventId: '11111111-2222-3333-4444-555555555555', eventType: 'push.received', emittedAt: '2026-11-21T11:00:00.000Z',
  repository: 'o/r', sha: SHA, ref: 'refs/heads/feat', defaultBranch: 'main', ...over,
});
function store() {
  const calls = [];
  return { calls, getQueueDepth: async () => 0, enqueueScan: async (a) => { calls.push(a); return { duplicate: false, id: 1 }; } };
}
const post = (b, s, lookupPullRequest) => processPushEvent({
  rawBody: JSON.stringify(b), signatureHeader: null, authorizationHeader: `Bearer ${SECRET}`,
  env: { GLUECRON_EMITTER_SECRET: SECRET }, sql: async () => [], queueStore: s, lookupPullRequest,
});

describe('events-push: re-request keeps the PR number', () => {
  it('attempt 2 without a PR field, head already a PR row: enqueued with that PR number', async () => {
    const s = store(); const asked = [];
    const res = await post(body({ attempt: 2 }), s, async (_sql, q) => { asked.push(q); return 9604; });
    assert.strictEqual(res.status, 202);
    assert.strictEqual(s.calls[0].pullRequestNumber, 9604);
    assert.deepStrictEqual(asked, [{ repository: 'o/r', sha: SHA, host: 'gluecron' }]);
  });
  it('reason "rerequest" is the same signal', async () => {
    const s = store();
    await post(body({ reason: 'rerequest' }), s, async () => 12);
    assert.strictEqual(s.calls[0].pullRequestNumber, 12);
  });
  it('control: a push with no PR stays PR-less and never asks', async () => {
    const s = store(); let asked = 0;
    await post(body(), s, async () => { asked++; return 9604; });
    assert.strictEqual(s.calls[0].pullRequestNumber, null);
    assert.strictEqual(asked, 0);
  });
  it('control: attempt 1 is not a re-request', async () => {
    const s = store(); let asked = 0;
    await post(body({ attempt: 1 }), s, async () => { asked++; return 5; });
    assert.strictEqual(s.calls[0].pullRequestNumber, null);
    assert.strictEqual(asked, 0);
  });
  it('control: a re-request for a head never seen as a PR stays PR-less', async () => {
    const s = store();
    await post(body({ attempt: 3 }), s, async () => null);
    assert.strictEqual(s.calls[0].pullRequestNumber, null);
  });
  it('control: a PR number the sender gave is never overridden', async () => {
    const s = store(); let asked = 0;
    await post(body({ attempt: 2, pullRequestNumber: 7 }), s, async () => { asked++; return 9; });
    assert.strictEqual(s.calls[0].pullRequestNumber, 7);
    assert.strictEqual(asked, 0);
  });
});

describe('scan-pr-lookup', () => {
  it('reads the newest PR row for (repository, host, sha), parameterised and lower-cased', async () => {
    let seen;
    const sql = async (strings, ...vals) => { seen = { text: strings.join('?'), vals }; return [{ pull_request_number: 9604 }]; };
    assert.strictEqual(await findPullRequestForHead(sql, { repository: 'o/r', sha: 'A'.repeat(40) }), 9604);
    assert.deepStrictEqual(seen.vals, ['o/r', 'gluecron', SHA]);
    assert.match(seen.text, /pull_request_number IS NOT NULL/);
  });
  it('no row, a bad value or a throwing sql is null, never an exception', async () => {
    assert.strictEqual(await findPullRequestForHead(async () => [], { repository: 'o/r', sha: SHA }), null);
    assert.strictEqual(await findPullRequestForHead(async () => [{ pull_request_number: 0 }], { repository: 'o/r', sha: SHA }), null);
    const quiet = console.error; console.error = () => {};
    try { assert.strictEqual(await findPullRequestForHead(async () => { throw new Error('x'); }, { repository: 'o/r', sha: SHA }), null); } finally { console.error = quiet; }
  });
});
