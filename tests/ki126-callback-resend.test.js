'use strict';

// KI 126(b)/(c) (GT-F.120): full-surface callback resend (hook + commitStatus + prComment)
// and dead-letter error verdict persistence in scan_queue.metadata.callback.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const lib = path.join(ROOT, 'website', 'app', 'lib');
const { buildGluecronPayload: buildPayload, resendUndeliveredVerdict, MAX_RESENDS } = require(path.join(lib, 'gluecron-callback.js')); // retired-ok: existing compatibility filename and export
const { sanitizeCallbackChannels, sanitizeErrorScanResult } = require(path.join(lib, 'callback-resend.js'));
const { processPushEvent } = require(path.join(lib, 'events-push.js'));
const { runWorkerTick } = require(path.join(lib, 'scan-worker.js'));
const store = require(path.join(lib, 'scan-queue-store.js'));

const SHA = 'a'.repeat(40);
const EVENT_ID = '11111111-2222-3333-4444-555555555555';
const ENV = {
  MERJAX_BASE_URL: 'https://host.example.test',
  MERJAX_API_TOKEN: 'glc_testtoken',
  MERJAX_CALLBACK_URL: 'https://host.example.test/api/hooks/gatetest',
  MERJAX_CALLBACK_SECRET: 'hook-secret',
  MERJAX_EMITTER_SECRET: 'emit-secret',
};
const CLEAN_RESULT = { modules: [{ name: 'm', status: 'passed' }], totalIssues: 0, duration: 5, status: 'complete' };
const sleepImpl = async () => {};
const fakeResponse = (status, data = {}) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => data });

function makeStoreRow(row) {
  const state = { row: { ...row, metadata: row.metadata ? JSON.parse(JSON.stringify(row.metadata)) : null } };
  const recorded = [];
  const queueStore = {
    recorded,
    getQueueDepth: async () => 0,
    enqueueScan: async () => ({ duplicate: true, id: null }),
    getScanByEventId: async () => state.row,
    recordCallbackDelivery: async (id, d) => {
      const built = store.buildCallbackRecord(d);
      recorded.push([id, built]);
      state.row = { ...state.row, metadata: { ...(state.row.metadata || {}), callback: built } };
    },
  };
  return { state, recorded, queueStore };
}

function doneRow(id, callback) {
  return { id, event_id: EVENT_ID, status: 'done', repository: 'o/r', sha: SHA, ref: 'refs/heads/feat', pull_request_number: 42, result_json: CLEAN_RESULT, metadata: { eventId: EVENT_ID, callback: store.buildCallbackRecord(callback) } };
}

function duplicatePush(queueStore, fetchImpl, overrides = {}) {
  const rawBody = JSON.stringify({ eventId: EVENT_ID, eventType: 'push.received', emittedAt: '2026-12-06T00:00:00Z', repository: 'o/r', sha: SHA, ref: 'refs/heads/feat', pullRequestNumber: 42, ...overrides });
  return processPushEvent({ rawBody, signatureHeader: null, authorizationHeader: 'Bearer emit-secret', env: ENV, sql: () => [], queueStore, fetchImpl, baseUrl: '', sleepImpl });
}

describe('KI 126(b) control pair 1: multi-channel resend without double-posting delivered channels', () => {
  const hookDoneOthers503 = { outcome: 'failed', status: 503, resends: 0, channels: { hook: { state: 'delivered', status: 200 }, commitStatus: { state: 'undelivered', status: 503 }, prComment: { state: 'undelivered', status: 503 } } };

  it('hook delivered + commitStatus & prComment failed -> retries ONLY commitStatus & prComment (0 hook calls)', async () => {
    const { state, queueStore } = makeStoreRow(doneRow(10, hookDoneOthers503));
    const hits = [];
    const fetchImpl = async (url, init) => {
      hits.push({ method: init.method, url });
      return url.includes('/issues/42/comments') ? fakeResponse(200, []) : fakeResponse(201, { id: 99 });
    };
    const res = await duplicatePush(queueStore, fetchImpl);
    assert.equal(res.status, 200);
    assert.equal(res.body.callback, 'delivered');
    assert.equal(hits.filter((h) => h.url.includes('/api/hooks/gatetest')).length, 0, 'hook must NOT be re-posted');
    assert.equal(hits.filter((h) => h.url.includes(`/statuses/${SHA}`)).length, 1);
    assert.equal(hits.filter((h) => h.url.includes('/pulls/42/comments')).length, 1);
    assert.equal(state.row.metadata.callback.state, 'delivered');
    assert.equal(state.row.metadata.callback.resends, 1);
    assert.equal(state.row.metadata.callback.channels.commitStatus.state, 'delivered');
    assert.equal(state.row.metadata.callback.channels.prComment.state, 'delivered');
  });

  it('partial progress: commitStatus succeeds on retry 1, prComment succeeds on retry 2 (0 duplicate calls)', async () => {
    const { state, queueStore } = makeStoreRow(doneRow(11, hookDoneOthers503));
    let round = 1;
    const roundHits = { 1: [], 2: [] };
    const fetchImpl = async (url, init) => {
      roundHits[round].push(`${init.method} ${new URL(url).pathname}`);
      if (url.includes('/statuses/')) return fakeResponse(201);
      if (url.includes('/issues/42/comments')) return fakeResponse(200, []);
      return round === 1 ? fakeResponse(503) : fakeResponse(201, { id: 101 });
    };
    assert.equal((await duplicatePush(queueStore, fetchImpl)).body.callback, 'undelivered');
    assert.equal(state.row.metadata.callback.channels.commitStatus.state, 'delivered');
    assert.equal(state.row.metadata.callback.channels.prComment.state, 'undelivered');
    round = 2;
    assert.equal((await duplicatePush(queueStore, fetchImpl)).body.callback, 'delivered');
    assert.equal(roundHits[2].filter((h) => h.includes('/api/hooks/') || h.includes('/statuses/')).length, 0);
    assert.equal(roundHits[2].filter((h) => h.includes('/pulls/42/comments')).length, 1);
    assert.equal(state.row.metadata.callback.resends, 2);
  });

  it('CONTROL: when all channels already succeeded, 0 calls are made', async () => {
    const { queueStore, recorded } = makeStoreRow(doneRow(12, {
      outcome: 'delivered', status: 200,
      channels: { hook: { state: 'delivered', status: 200 }, commitStatus: { state: 'delivered', status: 201 }, prComment: { state: 'delivered', status: 201 } },
    }));
    let calls = 0;
    const res = await duplicatePush(queueStore, async () => { calls += 1; return fakeResponse(200); });
    assert.equal(res.status, 200);
    assert.equal(res.body.callback, undefined);
    assert.equal(calls, 0);
    assert.equal(recorded.length, 0);
  });
});

describe('KI 126(c) control pair 2: dead-letter error callback persistence & resend', () => {
  function workerHarness(deadDelivery, reclaimRows = []) {
    const job = { id: 50, event_id: EVENT_ID, repository: 'o/r', sha: SHA, ref: 'refs/heads/main', pull_request_number: 7, host: store.DEFAULT_HOST, attempts: 5, metadata: { eventId: EVENT_ID } };
    const row = { ...job, status: 'dead', result_json: null, last_error: 'Cannot access repository o/r: HTTP 404' };
    const qs = {
      ensureScanQueueTable: async () => {},
      reclaimStuck: async () => ({ requeued: 0, deadLettered: reclaimRows }),
      claimNextJob: async () => (reclaimRows.length ? null : job),
      getQueueDepth: async () => 0, enqueueScan: async () => ({ duplicate: true, id: null }),
      getScanByEventId: async () => row, markDone: async () => ({}), markFailed: async () => ({ updated: true, stale: false }),
      recordCallbackDelivery: async (_id, d) => { row.metadata = { ...(row.metadata || {}), callback: store.buildCallbackRecord(d) }; },
    };
    return { row, qs, sendCallback: async () => deadDelivery };
  }

  it('dead-letter whose final callback gets HTTP 503 persists errorResult -> duplicate delivers honest error verdict', async () => {
    const { row, qs, sendCallback } = workerHarness({
      delivery: 'undelivered', status: 503,
      channels: { hook: { state: 'undelivered', status: 503 }, commitStatus: { state: 'delivered', status: 201 }, prComment: { state: 'skipped', status: 0 } },
    });
    await runWorkerTick({
      sql: () => [], queueStore: qs, sendCallback,
      runScan: async () => ({
        status: 'failed', modules: [], totalIssues: 0, notCheckedReason: 'git-host:host_error',
        error: 'https://user:secret@host.example/repo?token=abc&api_key=ak999&sig=s1 Bearer eyJsecret123 glc_patSecret9999 returned 503',
      }),
    });
    const saved = row.metadata.callback;
    assert.equal(saved.state, 'undelivered');
    assert.equal(saved.status, 503);
    assert.equal(saved.errorResult.status, 'failed');
    for (const leaked of ['secret', 'token=abc', 'ak999', 'sig=s1', 'eyJsecret123', 'glc_patSecret9999']) {
      assert.ok(!saved.errorResult.error.includes(leaked), `must redact ${leaked}: ${saved.errorResult.error}`);
    }

    const sentHooks = [];
    const res = await duplicatePush(qs, async (url, init) => {
      if (url.includes('/api/hooks/gatetest')) sentHooks.push(JSON.parse(init.body));
      return fakeResponse(200);
    });
    assert.equal(res.body.callback, 'delivered');
    assert.equal(sentHooks.length, 1);
    assert.equal(sentHooks[0].status, 'error');
    assert.equal(sentHooks[0].retryable, true);
    assert.equal(row.metadata.callback.state, 'delivered');
    assert.equal(row.metadata.callback.errorResult, undefined);
  });

  it('reclaim dead-letter whose callback gets HTTP 503 persists errorResult and resends cleanly', async () => {
    const reclaimRow = { id: 51, event_id: EVENT_ID, repository: 'o/r', sha: SHA, ref: 'refs/heads/main', pull_request_number: null, host: store.DEFAULT_HOST, attempts: 5, last_error: 'scan abandoned: the worker running it was lost 5 times', metadata: { eventId: EVENT_ID } };
    const { row, qs, sendCallback } = workerHarness({ delivery: 'undelivered', status: 503 }, [reclaimRow]);
    const tick = await runWorkerTick({ sql: () => [], queueStore: qs, runScan: async () => CLEAN_RESULT, sendCallback });
    assert.equal(tick.deadLetterCallbacks.failed, 1);
    assert.match(row.metadata.callback.errorResult.error, /worker running it was lost/);

    const bodies = [];
    const out = await resendUndeliveredVerdict({
      eventId: EVENT_ID, repository: 'o/r', sha: SHA, sql: () => [], queueStore: qs,
      env: { MERJAX_CALLBACK_URL: ENV.MERJAX_CALLBACK_URL, MERJAX_CALLBACK_SECRET: ENV.MERJAX_CALLBACK_SECRET },
      fetchImpl: async (_u, init) => { bodies.push(JSON.parse(init.body)); return fakeResponse(200); }, sleepImpl,
    });
    assert.equal(out.resent, true);
    assert.equal(bodies[0].status, 'error');
  });

  it('CONTROL: dead-letter whose initial callback returned 200 is marked delivered and not re-sent', async () => {
    const { row, qs, sendCallback } = workerHarness({
      delivery: 'delivered', status: 200,
      channels: { hook: { state: 'delivered', status: 200 }, commitStatus: { state: 'delivered', status: 201 }, prComment: { state: 'delivered', status: 201 } },
    });
    await runWorkerTick({ sql: () => [], queueStore: qs, sendCallback, runScan: async () => ({ status: 'failed', modules: [], totalIssues: 0, error: 'Cannot access repo: 404' }) });
    assert.equal(row.metadata.callback.state, 'delivered');
    assert.equal(row.metadata.callback.errorResult, undefined);
    let calls = 0;
    const res = await duplicatePush(qs, async () => { calls += 1; return fakeResponse(200); });
    assert.equal(calls, 0);
    assert.equal(res.body.callback, undefined);
  });

  it('tampering guard: corrupted dead-letter errorResult never emits passed', () => {
    const safe = sanitizeErrorScanResult({ status: 'complete', totalIssues: 0, error: '' });
    assert.equal(safe.status, 'failed');
    assert.equal(buildPayload({ repository: 'o/r', sha: SHA, scanResult: safe }).status, 'error');
    assert.equal(sanitizeCallbackChannels({ bad: { state: 'delivered', status: 200 } }), null);
  });
});

describe('KI 126 retry-cap control & tick route wiring', () => {
  it('stops retrying cleanly after MAX_RESENDS failed attempts with 0 further calls', async () => {
    const { state, queueStore } = makeStoreRow({
      id: 60, event_id: EVENT_ID, status: 'dead', repository: 'o/r', sha: SHA, ref: 'refs/heads/main', pull_request_number: null, result_json: null,
      metadata: {
        eventId: EVENT_ID,
        callback: store.buildCallbackRecord({
          outcome: 'failed', status: 503, resends: 0,
          channels: { hook: { state: 'undelivered', status: 503 }, commitStatus: { state: 'skipped', status: 0 }, prComment: { state: 'skipped', status: 0 } },
          errorResult: { status: 'failed', error: 'worker lost' },
        }),
      },
    });
    let calls = 0;
    const envOnlyHook = { MERJAX_CALLBACK_URL: ENV.MERJAX_CALLBACK_URL, MERJAX_CALLBACK_SECRET: ENV.MERJAX_CALLBACK_SECRET };
    const failFetch = async () => { calls += 1; return fakeResponse(503); };
    for (let i = 0; i < MAX_RESENDS; i += 1) {
      assert.equal((await resendUndeliveredVerdict({ eventId: EVENT_ID, repository: 'o/r', sha: SHA, sql: () => [], queueStore, env: envOnlyHook, fetchImpl: failFetch, sleepImpl })).resent, false);
    }
    assert.equal(state.row.metadata.callback.resends, MAX_RESENDS);
    const before = calls;
    const capped = await resendUndeliveredVerdict({ eventId: EVENT_ID, repository: 'o/r', sha: SHA, sql: () => [], queueStore, env: envOnlyHook, fetchImpl: failFetch, sleepImpl });
    assert.equal(capped.resent, false);
    assert.equal(capped.reason, 'resend-cap');
    assert.equal(calls, before);
  });

  it('legacy-row compatibility: done row without channels resends all configured channels; dead row without errorResult is a safe no-op', async () => {
    const { state, queueStore } = makeStoreRow(doneRow(70, { outcome: 'failed', status: 503, resends: 0 }));
    const paths = [];
    const fetchImpl = async (url) => {
      paths.push(new URL(url).pathname);
      return url.includes('/issues/42/comments') ? fakeResponse(200, []) : fakeResponse(201, { id: 5 });
    };
    const res = await duplicatePush(queueStore, fetchImpl);
    assert.equal(res.body.callback, 'delivered');
    assert.ok(paths.some((p) => p.includes('/api/hooks/gatetest')));
    assert.ok(paths.some((p) => p.includes(`/statuses/${SHA}`)));
    assert.ok(paths.some((p) => p.includes('/pulls/42/comments')));
    assert.equal(state.row.metadata.callback.channels.hook.state, 'delivered');

    const deadLegacy = makeStoreRow({
      id: 71, event_id: EVENT_ID, status: 'dead', repository: 'o/r', sha: SHA, ref: 'refs/heads/main',
      pull_request_number: null, result_json: null, metadata: { callback: { state: 'undelivered', status: 503, resends: 0 } },
    });
    let calls = 0;
    const out = await resendUndeliveredVerdict({ eventId: EVENT_ID, repository: 'o/r', sha: SHA, sql: () => [], queueStore: deadLegacy.queueStore, env: ENV, fetchImpl: async () => { calls += 1; return fakeResponse(200); }, sleepImpl });
    assert.equal(out.resent, false);
    assert.equal(out.reason, 'nothing-to-resend');
    assert.equal(calls, 0);
  });

  it('worker tick route returns per-channel status including prComment failures', () => {
    const src = fs.readFileSync(path.join(ROOT, 'website', 'app', 'api', 'scan', 'worker', 'tick', 'route.ts'), 'utf8');
    assert.match(src, /channels:\s*NonNullable<Delivery\["channels"\]>/);
    assert.match(src, /channels\.prComment\s*=\s*\{\s*state:\s*prRes\.ok/);
    assert.match(src, /return\s*\{\s*delivery,\s*status:.*channels\s*\}/);
  });
});
