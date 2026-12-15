'use strict';

// GT-F.116 (ADR-010 stage 3): the request door end to end against the REAL worker path.
// An enqueued request row must be executed by runWorkerTick to a result_json the poll returns,
// the door must hold no engine import, and an anonymous flood must be bounded.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const { handleScanRequestPost, handleScanRequestGet } = require(lib('scan-request-handlers.js'));
const { MAX_INFLIGHT_PER_REQUESTER, enqueueRequestScan } = require(lib('scan-enqueue-poll.js'));
const { runWorkerTick, isGitRepoUrl } = require(lib('scan-worker.js'));
const real = require(lib('scan-queue-store.js'));

function fakeStore(inflight = () => 0) {
  const rows = new Map();
  let n = 0;
  const store = {
    rows,
    publicStatusFor: real.publicStatusFor,
    async enqueueScan(a) {
      const id = ++n;
      rows.set(a.eventId, { id, event_id: a.eventId, repository: a.repository, sha: a.sha, host: a.host, attempts: 1, triggered_by: a.triggeredBy, metadata: a.metadata, status: 'queued', result_json: null, last_error: null });
      return { duplicate: false, id };
    },
    async getScanByEventId(e) { return rows.get(e) || null; },
  };
  const sql = async () => [{ n: inflight(rows) }];
  return { store, sql };
}

function workerStore(row) {
  const calls = { markDone: [], markFailed: [] };
  return {
    calls,
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => row,
    markDone: async (id, result) => { calls.markDone.push(result); row.status = 'done'; row.result_json = result; return { updated: true, stale: false }; },
    markFailed: async (id, err) => { calls.markFailed.push(String(err)); row.status = 'dead'; return { updated: true, stale: false }; },
    markNotChecked: async () => ({ updated: true, stale: false }),
  };
}
const usageStore = {
  resolveAccountKey: () => 'k', aiTotalsFromModules: () => ({ aiCalls: 0, tokensIn: 0, tokensOut: 0, usd: 0 }),
  countBlockingFindings: () => 0, recordUsage: async () => ({ id: 1 }),
};
const SQL = Object.assign(async () => [], { query: async () => [] });
const COMPLETE = { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 };

async function runTick(row, runScan) {
  const qs = workerStore(row);
  await runWorkerTick({ sql: SQL, queueStore: qs, runScan, sendCallback: async () => {}, usageStore });
  return qs;
}

describe('GT-F.116 request door -> real worker -> poll', () => {
  it('POST answers 202 with no result; the worker runs the row; the poll returns the result', async () => {
    const { store, sql } = fakeStore();
    const post = await handleScanRequestPost({ kind: 'preview', body: { repoUrl: 'https://github.com/o/r' }, requesterKey: 'ip1', sql, store });
    assert.equal(post.status, 202);
    assert.equal(post.body.result, undefined);
    const row = store.rows.get(post.body.id);
    assert.equal(row.host, 'api');
    assert.ok(isGitRepoUrl(row.metadata.url), 'admitted url is one the worker fetches');

    const scanned = [];
    const qs = await runTick(row, async (url, tier) => { scanned.push([url, tier]); return COMPLETE; });
    assert.deepEqual(scanned.map((s) => s[0]), ['https://github.com/o/r']);
    assert.equal(qs.calls.markDone.length, 1);
    assert.equal(qs.calls.markFailed.length, 0);

    const got = await handleScanRequestGet({ eventId: post.body.id, requesterKey: 'ip1', sql, store });
    assert.equal(got.status, 200);
    assert.equal(got.body.state, 'completed');
    assert.equal(got.body.result.status, 'complete');
  });

  it('control: a row without metadata.url (the pre-fix shape) is failed by the worker, not run', async () => {
    const row = { id: 9, event_id: 'req:preview:' + 'a'.repeat(32), repository: 'o/r', sha: 'HEAD', host: 'api', attempts: 1, triggered_by: 'req:x', metadata: { requestKind: 'preview', tier: 'quick' }, status: 'queued' };
    let ran = 0;
    const qs = await runTick(row, async () => { ran++; return COMPLETE; });
    assert.equal(ran, 0);
    assert.match(qs.calls.markFailed[0], /no metadata\.url/);
  });

  it('a non-git url is refused at admission (the worker would only mark it not-checked)', async () => {
    const { store, sql } = fakeStore();
    for (const repoUrl of ['https://example.com/o/r', 'o/r', 'file:///etc/passwd', 'http://169.254.169.254/']) {
      const r = await handleScanRequestPost({ kind: 'preview', body: { repoUrl }, requesterKey: 'ip1', sql, store });
      assert.equal(r.status, 400, repoUrl);
    }
    assert.equal(store.rows.size, 0);
  });

  it('anonymous flood is bounded: no requester key is refused; a held requester hits the in-flight cap', async () => {
    const { store, sql } = fakeStore((rows) => [...rows.values()].filter((r) => r.triggered_by === 'req:' + [...rows.values()][0].triggered_by.slice(4)).length);
    const anon = await handleScanRequestPost({ kind: 'preview', body: { repoUrl: 'https://github.com/o/r' }, requesterKey: undefined, sql, store });
    assert.equal(anon.status, 400);
    assert.equal(anon.body.code, 'requester-required');
    assert.equal(store.rows.size, 0);

    const codes = [];
    for (let i = 0; i < MAX_INFLIGHT_PER_REQUESTER + 2; i++) {
      codes.push((await handleScanRequestPost({ kind: 'preview', body: { repoUrl: 'https://github.com/o/r' }, requesterKey: 'ip1', sql, store })).status);
    }
    assert.deepEqual(codes, [202, 202, 429, 429]);
    assert.equal(store.rows.size, MAX_INFLIGHT_PER_REQUESTER);
    // control: a second requester is unaffected by the first one's cap
    const other = fakeStore(() => 0);
    assert.equal((await handleScanRequestPost({ kind: 'preview', body: { repoUrl: 'https://github.com/o/r' }, requesterKey: 'ip2', sql: other.sql, store: other.store })).status, 202);
  });

  it('an unreadable queue is not_checked (503), never admitted', async () => {
    const { store } = fakeStore();
    const r = await handleScanRequestPost({ kind: 'preview', body: { repoUrl: 'https://github.com/o/r' }, requesterKey: 'ip1', sql: async () => { throw new Error('down'); }, store });
    assert.equal(r.status, 503);
    assert.equal(r.body.state, 'not_checked');
    assert.equal(store.rows.size, 0);
  });

  it('the Stripe webhook kind is refused by the door; poll of a foreign id is 404', async () => {
    const { store, sql } = fakeStore();
    const s = await enqueueRequestScan({ kind: 'stripe-webhook', repoUrl: 'https://github.com/o/r', requesterKey: 'a', sql, store });
    assert.equal(s.state, 'refused');
    const post = await handleScanRequestPost({ kind: 'preview', body: { repoUrl: 'https://github.com/o/r' }, requesterKey: 'a', sql, store });
    assert.equal((await handleScanRequestGet({ eventId: post.body.id, requesterKey: 'b', sql, store })).status, 404);
    assert.equal((await handleScanRequestGet({ eventId: post.body.id, requesterKey: undefined, sql, store })).status, 404);
  });

  it('a public Merjax url is admitted and the worker reads it anonymously behind the public gate, at the free quick tier; a non-door api row naming Merjax is not run', async () => {
    const { store, sql } = fakeStore();
    for (const repoUrl of ['https://merjax.com/o/r', 'https://gluecron.com/o/r']) {  // retired-ok: compatibility identifier
      const post = await handleScanRequestPost({ kind: 'preview', body: { repoUrl, tier: 'quick' }, requesterKey: 'ip9', sql, store });
      assert.equal(post.status, 202, repoUrl);
      const seen = [];
      const qs = await runTick(store.rows.get(post.body.id), async (url, tier, opts) => { seen.push([url, tier, opts]); return COMPLETE; });
      assert.deepEqual(seen, [[repoUrl, 'quick', { freeSuite: true, trust: 'untrusted', credential: { token: '', source: 'anonymous' }, gatePublicMerjax: true }]]);
      assert.equal(qs.calls.markDone.length, 1);
    }
    // CONTROL: the same url on a row with no request kind keeps the old behaviour (not a git url to the worker: never run).
    const plain = { id: 11, event_id: 'api:x', repository: 'merjax.com/o/r', sha: 'HEAD', host: 'api', attempts: 1, triggered_by: 'k', metadata: { url: 'https://merjax.com/o/r' }, status: 'queued' };
    let ran = 0;
    await runTick(plain, async () => { ran++; return COMPLETE; });
    assert.equal(ran, 0);
  });

  it('a github door row asks the worker for the free suite read; a plain api row does not', async () => {
    const { store, sql } = fakeStore();
    const post = await handleScanRequestPost({ kind: 'preview', body: { repoUrl: 'https://github.com/o/r', tier: 'quick' }, requesterKey: 'ip8', sql, store });
    const seen = [];
    await runTick(store.rows.get(post.body.id), async (...a) => { seen.push(a); return COMPLETE; });
    assert.deepEqual(seen[0].slice(1), ['quick', { freeSuite: true, trust: 'untrusted' }]);
    const plain = { id: 12, event_id: 'api:y', repository: 'github.com/o/r', sha: 'HEAD', host: 'api', attempts: 1, triggered_by: 'k', metadata: { url: 'https://github.com/o/r' }, status: 'queued' };
    const plainSeen = [];
    await runTick(plain, async (...a) => { plainSeen.push(a); return COMPLETE; });
    assert.equal(plainSeen[0].length, 2, 'a plain api row calls runScan(url, tier) with no options');
  });

  it('the door modules import no scan engine', () => {
    for (const f of ['scan-request-handlers.js', 'scan-enqueue-poll.js', 'git-repo-url.js']) {
      const src = fs.readFileSync(lib(f), 'utf8');
      assert.ok(!/require\(['"]\.\/(scan-engine-dispatch|scan-executor|cli-engine-runner|engine-thread|scan-modules|scan-worker)/.test(src), f);
    }
  });
});
