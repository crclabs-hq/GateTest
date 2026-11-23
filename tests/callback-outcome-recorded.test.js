// KI 196: a delivered git-host callback left no record on the scan row; only a
// failed one did. Every attempt now records its outcome, bounded and secret-free.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const lib = path.resolve(__dirname, '..', 'website', 'app', 'lib');
const store = require(path.join(lib, 'scan-queue-store.js'));
const { runWorkerTick } = require(path.join(lib, 'scan-worker.js'));
const { githubDeliveryOf } = require(path.join(lib, 'github-callback.js'));

const SHA = 'a'.repeat(40);
const RESULT = { modules: [{ name: 'm', status: 'passed' }], totalIssues: 0, duration: 5, status: 'complete' };
const job = { id: 7399, event_id: 'f1928762', repository: 'o/r', sha: SHA, ref: 'refs/heads/main', host: 'gluecron', attempts: 1 };

async function tick({ sendCallback, recordThrows = false, withRecorder = true } = {}) {
  const recorded = [];
  const qs = {
    ensureScanQueueTable: async () => {}, reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => job, markDone: async () => ({}), markFailed: async () => ({}),
  };
  if (withRecorder) qs.recordCallbackDelivery = async (id, d) => { if (recordThrows) throw new Error('db down'); recorded.push([id, d]); };
  const out = await runWorkerTick({ sql: () => [], queueStore: qs, runScan: async () => RESULT, sendCallback });
  return { out, recorded };
}

describe('every callback attempt is recorded on the row', () => {
  it('delivered writes outcome delivered with its status and ms (fails on main)', async () => {
    const { out, recorded } = await tick({ sendCallback: async () => ({ delivery: 'delivered', status: 200 }) });
    assert.strictEqual(out.callback, 'delivered');
    assert.strictEqual(recorded.length, 1);
    assert.strictEqual(recorded[0][0], 7399);
    assert.strictEqual(recorded[0][1].outcome, 'delivered');
    assert.strictEqual(recorded[0][1].status, 200);
    assert.ok(Number.isFinite(recorded[0][1].ms));
  });
  it('failed writes outcome failed with a reason, as before', async () => {
    const { out, recorded } = await tick({ sendCallback: async () => ({ delivery: 'undelivered', status: 429 }) });
    assert.strictEqual(out.callback, 'undelivered');
    assert.strictEqual(recorded[0][1].outcome, 'failed');
    assert.strictEqual(recorded[0][1].status, 429);
    assert.strictEqual(recorded[0][1].reason, 'host_refused');
  });
  it('a sender that throws is recorded failed', async () => {
    const { recorded } = await tick({ sendCallback: async () => { throw new Error('boom'); } });
    assert.strictEqual(recorded[0][1].outcome, 'failed');
    assert.strictEqual(recorded[0][1].reason, 'unreachable');
  });
  it('not configured writes not_sent with a reason', async () => {
    const { recorded } = await tick({ sendCallback: async () => ({ delivery: 'not_configured', status: 0 }) });
    assert.strictEqual(recorded[0][1].outcome, 'not_sent');
    assert.strictEqual(recorded[0][1].reason, 'not_configured');
  });
  it('no sender at all writes not_sent', async () => {
    const { recorded } = await tick({});
    assert.strictEqual(recorded[0][1].outcome, 'not_sent');
    assert.strictEqual(recorded[0][1].reason, 'no_sender');
  });
  it('a sender that reports nothing is not_checked, never a delivered', async () => {
    const { out, recorded } = await tick({ sendCallback: async () => undefined });
    assert.strictEqual(out.callback, undefined);
    assert.strictEqual(recorded[0][1].outcome, 'not_checked');
  });
  it('recording that throws never fails the scan', async () => {
    const { out } = await tick({ sendCallback: async () => ({ delivery: 'delivered', status: 200 }), recordThrows: true });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.callback, 'delivered');
  });
  it('a store without the recorder never fails the scan', async () => {
    const { out } = await tick({ sendCallback: async () => ({ delivery: 'delivered', status: 200 }), withRecorder: false });
    assert.strictEqual(out.ok, true);
  });
});

describe('the stored record', () => {
  it('delivered is not re-sendable; failed keeps the legacy undelivered state', () => {
    assert.strictEqual(store.buildCallbackRecord({ outcome: 'delivered', status: 200 }).state, 'delivered');
    assert.strictEqual(store.buildCallbackRecord({ outcome: 'failed', status: 429 }).state, 'undelivered');
    assert.strictEqual(store.buildCallbackRecord({ state: 'undelivered', status: 429 }).outcome, 'failed');
    assert.strictEqual(store.buildCallbackRecord({ state: 'delivered', resends: 1 }).outcome, 'delivered');
  });
  it('carries no token, url or body key, and drops an unsafe reason', () => {
    const r = store.buildCallbackRecord({
      outcome: 'failed', status: 500, ms: 12.4, reason: 'https://h.example/x?token=abc',
      token: 'secret', url: 'https://h.example', body: '{"x":1}',
    });
    assert.deepStrictEqual(Object.keys(r).sort(), ['at', 'ms', 'outcome', 'resends', 'state', 'status']);
    for (const k of ['token', 'url', 'body', 'reason']) assert.ok(!(k in r), k);
    assert.strictEqual(r.ms, 12);
    assert.ok(store.CALLBACK_OUTCOMES.includes(r.outcome));
  });
  it('is written parameterised into metadata.callback', async () => {
    let text = ''; let vals = [];
    await store.recordCallbackDelivery(5, { outcome: 'delivered', status: 200, ms: 37 }, (s, ...v) => { text = s.join('?'); vals = v; return Promise.resolve([]); });
    assert.match(text, /'callback'/);
    assert.strictEqual(vals[1], 5);
    assert.strictEqual(JSON.parse(vals[0]).outcome, 'delivered');
  });
});

describe('GitHub host parity helper', () => {
  it('maps the sender result to the three states', () => {
    assert.strictEqual(githubDeliveryOf({ statusSent: true, commentSent: false }).delivery, 'delivered');
    assert.strictEqual(githubDeliveryOf({ statusSent: false, reason: 'no-token' }).delivery, 'not_configured');
    assert.strictEqual(githubDeliveryOf({ statusSent: false }).delivery, 'undelivered');
    assert.strictEqual(githubDeliveryOf(undefined).delivery, 'undelivered');
  });
});

describe('GitHub dispatch records its outcome end to end (KI 196)', () => {
  const fs = require('fs');
  const gh = require(path.join(lib, 'github-callback.js'));
  const ghJob = { ...job, id: 8001, host: 'github', repository: 'o/r' };
  const fakeFetch = (statusCode) => async (url) => ({
    status: String(url).includes('/statuses/') ? statusCode : 200, ok: true, json: async () => ({}), text: async () => '',
  });
  async function ghTick(statusCode) {
    const recorded = [];
    const qs = {
      ensureScanQueueTable: async () => {}, reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => ghJob, markDone: async () => ({}), markFailed: async () => ({}),
      recordCallbackDelivery: async (id, d) => { recorded.push([id, d]); },
    };
    // The same composition route.ts dispatchCallback performs for host 'github'.
    const sendCallback = async (a) => gh.githubDeliveryOf(await gh.sendGithubCallback({
      repository: a.repository, sha: a.sha, scanResult: a.scanResult, token: 't', fetchImpl: fakeFetch(statusCode), env: {},
    }));
    await runWorkerTick({ sql: () => [], queueStore: qs, runScan: async () => RESULT, sendCallback });
    return recorded;
  }
  it('commit status 201 records delivered with its status', async () => {
    const r = await ghTick(201);
    assert.strictEqual(r[0][1].outcome, 'delivered');
    assert.strictEqual(r[0][1].status, 201);
  });
  it('commit status 403 records failed with its status', async () => {
    const r = await ghTick(403);
    assert.strictEqual(r[0][1].outcome, 'failed');
    assert.strictEqual(r[0][1].status, 403);
  });
  it('route.ts returns the helper result for GitHub hosts', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'website', 'app', 'api', 'scan', 'worker', 'tick', 'route.ts'), 'utf8');
    assert.match(src, /return githubDeliveryOf\(await sendGithubCallback\(/);
  });
});
