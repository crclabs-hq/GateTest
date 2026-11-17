'use strict';

/**
 * A hosted scan that is read-partial ONLY because the git host's deadline cut
 * the reads (transient) is re-queued once and shown as `pending` while it waits;
 * a second partial posts `error` as before; a non-deadline gap is never retried.
 * Incident 2026-11-16: a deadline-partial `error` read as a final refusal by the
 * merge train stranded four PRs for two hours.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const LIB = path.resolve(__dirname, '..', 'website', 'app', 'lib');
const verdict = require(path.join(LIB, 'gate-verdict.js'));
const gl = require(path.join(LIB, 'gluecron-callback.js'));
const gh = require(path.join(LIB, 'github-callback.js'));
const { runWorkerTick } = require(path.join(LIB, 'scan-worker.js'));
const store = require(path.join(LIB, 'scan-queue-store.js'));

const SHA = 'b'.repeat(40);
const base = { status: 'complete', modules: [{ name: 'm', status: 'passed' }], totalIssues: 0, engineMeta: { gateStatus: 'PASSED' } };
const withReads = (statuses, unread, intended = 200) => ({ ...base, readCoverage: { intended, unread, statuses, unreadPaths: [] } });
const deadlinePartial = withReads({ deadline: 129 }, 129);
const notFoundPartial = withReads({ 404: 3 }, 3);
const clean = { ...base };

function fakeStore(job) {
  const calls = { requeue: [], markDone: 0, markFailed: 0 };
  return {
    calls,
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => job,
    markDone: async () => { calls.markDone++; return { updated: true, stale: false }; },
    markFailed: async () => { calls.markFailed++; return { updated: true, stale: false }; },
    markNotChecked: async () => ({ updated: true, stale: false }),
    requeueForReadRetry: async (id, cause) => { calls.requeue.push({ id, cause }); return { updated: true, stale: false, retried: true }; },
  };
}
const jobOf = (over = {}) => ({ id: 7, event_id: 'e', repository: 'acme/app', sha: SHA, ref: 'refs/heads/main', pull_request_number: 3, attempts: 1, host: 'gluecron', metadata: null, ...over });

async function tick(scanResult, job) {
  const q = fakeStore(job);
  const sent = [];
  const out = await runWorkerTick({ sql: () => [], queueStore: q, runScan: async () => scanResult, sendCallback: async (a) => { sent.push(a); } });
  return { q, sent, out };
}

describe('worker: one read-retry for a deadline-only partial', () => {
  it('first run, deadline partial: re-enqueued once, interim callback is readRetrying, not marked done', async () => {
    const { q, sent, out } = await tick(deadlinePartial, jobOf());
    assert.deepEqual(q.calls.requeue, [{ id: 7, cause: 'deadline' }]);
    assert.equal(q.calls.markDone, 0);
    assert.equal(out.readRetry, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].readRetrying, true);
  });

  it('the retry run (marker in metadata), still partial: error posted, completes, not re-enqueued again', async () => {
    const { q, sent, out } = await tick(deadlinePartial, jobOf({ attempts: 2, metadata: { readRetry: { count: 1 } } }));
    assert.equal(q.calls.requeue.length, 0);
    assert.equal(q.calls.markDone, 1);
    assert.notEqual(out.readRetry, true);
    assert.equal(sent.length, 1);
    assert.ok(!sent[0].readRetrying);
    assert.equal(gl.buildGluecronPayload(sent[0]).status, 'error');
  });

  it('a non-deadline partial (404): never retried, error at once, as before', async () => {
    const { q, sent } = await tick(notFoundPartial, jobOf());
    assert.equal(q.calls.requeue.length, 0);
    assert.equal(q.calls.markDone, 1);
    assert.ok(!sent[0].readRetrying);
    assert.equal(gl.buildGluecronPayload(sent[0]).status, 'error');
  });

  it('a mixed gap (deadline plus 404) is not a deadline-only partial: no retry', async () => {
    const { q } = await tick(withReads({ deadline: 5, 404: 1 }, 6), jobOf());
    assert.equal(q.calls.requeue.length, 0);
  });

  it('control: a clean read is unchanged (done, passed, no retry)', async () => {
    const { q, sent } = await tick(clean, jobOf());
    assert.equal(q.calls.requeue.length, 0);
    assert.equal(q.calls.markDone, 1);
    assert.equal(gl.buildGluecronPayload(sent[0]).status, 'passed');
    assert.equal(gl.buildGluecronPayload(sent[0]).readPartial, undefined);
  });

  it('no attempts left, or a store that refuses the re-queue: falls through to the terminal verdict', async () => {
    const spent = await tick(deadlinePartial, jobOf({ attempts: store.MAX_ATTEMPTS }));
    assert.equal(spent.q.calls.requeue.length, 0);
    assert.equal(spent.q.calls.markDone, 1);
    const q = fakeStore(jobOf());
    q.requeueForReadRetry = async () => ({ updated: false, stale: false, retried: false });
    const sent = [];
    await runWorkerTick({ sql: () => [], queueStore: q, runScan: async () => deadlinePartial, sendCallback: async (a) => { sent.push(a); } });
    assert.equal(q.calls.markDone, 1);
    assert.ok(!sent[0].readRetrying);
  });
});

describe('Merjax payload: pending while retrying, error after, readPartial only when partial', () => {
  const args = { repository: 'acme/app', sha: SHA, ref: 'refs/heads/main' };
  it('retrying: status pending, the partial sentence plus "retrying the unread files", readPartial.retrying true', () => {
    const p = gl.buildGluecronPayload({ ...args, scanResult: deadlinePartial, readRetrying: true });
    assert.equal(p.status, 'pending');
    assert.match(p.summary, /^◐ Partial: 129 of 200 files could not be read from the git host \(deadline x129\)/);
    assert.match(p.summary, /retrying the unread files/);
    assert.deepEqual(p.readPartial, { cause: 'deadline', unread: 129, attempted: 200, retrying: true });
  });
  it('not retrying: error, same sentence without the retry clause, readPartial.retrying false', () => {
    const p = gl.buildGluecronPayload({ ...args, scanResult: deadlinePartial });
    assert.equal(p.status, 'error');
    assert.doesNotMatch(p.summary, /retrying/);
    assert.deepEqual(p.readPartial, { cause: 'deadline', unread: 129, attempted: 200, retrying: false });
  });
  it('a non-deadline cause names that status; readRetrying is ignored for it (still error)', () => {
    const p = gl.buildGluecronPayload({ ...args, scanResult: notFoundPartial, readRetrying: true });
    assert.equal(p.status, 'error');
    assert.deepEqual(p.readPartial, { cause: '404', unread: 3, attempted: 200, retrying: false });
  });
  it('control: a clean scan carries no readPartial key at all', () => {
    assert.ok(!('readPartial' in gl.buildGluecronPayload({ ...args, scanResult: clean })));
  });
});

describe('GitHub path: the same interim pending', () => {
  it('commit state pending and a short description while retrying; error otherwise', () => {
    assert.equal(gh.toCommitState(deadlinePartial, 'strict', { readRetrying: true }), 'pending');
    const d = gh.buildDescription(deadlinePartial, 'strict', { readRetrying: true });
    assert.match(d, /^◐ Partial: 129 of 200 files could not be read from the git host/);
    assert.match(d, /retrying the unread files/);
    assert.ok(d.length <= 140);
    assert.equal(gh.toCommitState(deadlinePartial, 'strict'), 'error');
    assert.equal(gh.toCommitState(notFoundPartial, 'strict', { readRetrying: true }), 'error');
  });
  it('sendGithubCallback posts the pending status and no PR comment while retrying', async () => {
    const posts = [];
    const fetchImpl = async (url, init) => {
      if (init && init.method === 'POST') posts.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    };
    const r = await gh.sendGithubCallback({ repository: 'acme/app', sha: SHA, pullRequestNumber: 3, scanResult: deadlinePartial, readRetrying: true, token: 't', fetchImpl, env: {} });
    const status = posts.find((p) => /\/statuses\//.test(p.url));
    assert.equal(status.body.state, 'pending');
    assert.equal(posts.filter((p) => /comments/.test(p.url)).length, 0);
    assert.equal(r.commentReason, 'read-retry-pending');
  });
});

describe('pinned text the git host matches on (older deploys): do not reword', () => {
  it('the partial sentence keeps its prefix and phrase, with and without the retry clause', () => {
    for (const retrying of [false, true]) {
      const s = verdict.readVerdictSentence(deadlinePartial, { retrying });
      assert.ok(s.startsWith('◐ Partial:'), s);
      assert.ok(s.includes('could not be read from the git host'), s);
    }
  });
});

describe('store: the re-queue is bounded in SQL, by the row', () => {
  it('requeueForReadRetry refuses a row that already carries the marker or has used every attempt', async () => {
    let text = '';
    const sql = (strings) => { text = strings.join('?'); return []; };
    const out = await store.requeueForReadRetry(7, 'deadline', sql, { claim: { attempts: 1 } });
    assert.equal(out.retried, false);
    assert.match(text, /NOT \(COALESCE\(metadata, '\{\}'::jsonb\) \? 'readRetry'\)/);
    assert.match(text, /attempts < /);
    assert.match(text, /next_run_at = NOW\(\)/);
  });
});
