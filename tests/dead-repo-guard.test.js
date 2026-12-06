'use strict';
// Dead-repository guard (audit 2026-11-30 A10). The SQL is proven on a real PostgreSQL in
// tests/heavy/dead-repo-guard-real-postgres.test.js. Here: what counts as "gone", the fail-open
// behaviour, and that the worker and both webhooks are wired to it.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const g = require('../website/app/lib/dead-repo-guard.js');

const lib = (f) => fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', f), 'utf8');

describe('isRepoGoneResult: only not-found / no-access counts', () => {
  it('fires: the real failure texts and typed kinds from the audit', () => {
    assert.equal(g.isRepoGoneResult({ error: 'Cannot access repository crclabs-hq/GateTest: repository not found' }), true);
    assert.equal(g.isRepoGoneResult({}, '[terminal] Cannot access repository ccantynz-alt/DavenRoe: 404 Not Found'), true);
    assert.equal(g.isRepoGoneResult({ notCheckedReason: 'git-host:credential_rejected' }, 'x'), true);
    assert.equal(g.isRepoGoneResult({ notCheckedReason: 'git-host:tree_refused' }, 'x'), true);
  });

  it('quiet: a working repository failing for another reason is never counted', () => {
    for (const msg of [
      'Cannot access repository o/r: rate limit exceeded (404 from proxy)',
      'Cannot access repository o/r: request timed out',
      'Cannot access repository o/r: host returned 503',
      'scan returned status=500',
      'engine: out of memory',
    ]) assert.equal(g.isRepoGoneResult({}, msg), false, msg);
    for (const k of ['host_error', 'unreachable', 'no_credential', 'ref_moved']) {
      assert.equal(g.isRepoGoneResult({ notCheckedReason: `git-host:${k}` }, 'Cannot access repository o/r: not found'), false, k);
    }
  });
});

describe('the guard never drops or breaks a working path', () => {
  it('fails open: no sql, or a throwing sql, queues the scan', async () => {
    assert.deepEqual(await g.checkWebhook({ repository: 'o/r' }), { skip: false });
    const boom = async () => { throw new Error('db down'); };
    assert.deepEqual(await g.checkWebhook({ sql: boom, repository: 'o/r' }), { skip: false });
    assert.equal((await g.recordScanOutcome({ sql: boom, repository: 'o/r', gone: true })).state, 'not_checked');
  });

  it('control pair: only a row that itself says suppressed skips (a store that returns an unrelated row does not)', async () => {
    const answering = (row) => async () => [row];
    assert.deepEqual(await g.checkWebhook({ sql: answering({ installation_id: '777' }), repository: 'o/r' }), { skip: false });
    const held = await g.checkWebhook({ sql: answering({ consecutive: 3, last_error: 'x', suppressed_at: '2026-11-30T00:00:00Z', installation_id: null }), repository: 'o/r' });
    assert.equal(held.skip, true);
    assert.equal(held.reason, 'repo_unreachable');
  });

  it('a transient failure neither counts nor clears (no statement is issued)', async () => {
    let calls = 0;
    const sql = async () => { calls += 1; return []; };
    assert.equal((await g.recordJobOutcome({ sql, job: { repository: 'o/r', host: 'github' }, ok: false, scanResult: {}, message: 'timed out' })).state, 'unchanged');
    assert.equal(calls, 0);
  });

  it('a retry attempt (final:false) never counts', async () => {
    let calls = 0;
    const sql = async () => { calls += 1; return []; };
    const job = { id: 1, repository: 'o/r', host: 'github' };
    await g.recordJobOutcome({ sql, job, ok: false, scanResult: {}, message: 'Cannot access repository o/r: not found', final: false });
    assert.equal(calls, 0);
  });

  it('reads the installation off a queue row, object or JSON text', () => {
    const seen = [];
    const sql = async (s, ...v) => { seen.push(v); return [{ consecutive: 1, suppressed: false }]; };
    return Promise.all([
      g.recordJobOutcome({ sql, job: { repository: 'o/r', host: 'github', metadata: { installationId: 7 } }, ok: false, scanResult: {}, message: 'Cannot access repository o/r: not found' }),
      g.recordJobOutcome({ sql, job: { repository: 'o/r', host: 'github', metadata: '{"installationId":9}' }, ok: false, scanResult: {}, message: 'Cannot access repository o/r: not found' }),
    ]).then(() => {
      assert.ok(seen[0].includes(7));
      assert.ok(seen[1].includes(9));
    });
  });
});

describe('the worker counts a failure only while its claim still owns the row', () => {
  const { runWorkerTick } = require('../website/app/lib/scan-worker.js');
  const { MAX_ATTEMPTS } = require('../website/app/lib/scan-queue-store.js');

  /** One final not-found failure through the real tick; returns the guard's INSERT count and the tick result. */
  async function failingTick(markFailed) {
    const inserts = [];
    const sql = async (strings) => {
      const text = strings.join('?');
      if (/INSERT INTO dead_repo_guard/.test(text)) { inserts.push(text); return [{ consecutive: 1, suppressed: false }]; }
      return [];
    };
    const job = { id: 42, event_id: 'e', repository: 'alice/webapp', host: 'github', sha: 'a'.repeat(40), ref: 'refs/heads/main', pull_request_number: null, attempts: MAX_ATTEMPTS };
    const queueStore = {
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }), claimNextJob: async () => job, markFailed,
      markDone: async () => ({ updated: true, stale: false }), markNotChecked: async () => ({ updated: true, stale: false }),
    };
    const runScan = async () => ({ status: 'failed', modules: [], error: 'Cannot access repository alice/webapp: repository not found' });
    const result = await runWorkerTick({ sql, queueStore, runScan, sendCallback: async () => {} });
    return { inserts: inserts.length, result };
  }

  it('fires: the current claim failing not-found is counted once', async () => {
    const { inserts, result } = await failingTick(async () => ({ updated: true, stale: false }));
    assert.equal(result.stale, undefined);
    assert.equal(inserts, 1);
  });

  it('quiet: a superseded / reclaimed run (stale claim) counts nothing against the repository', async () => {
    const { inserts, result } = await failingTick(async () => ({ updated: false, stale: true }));
    assert.equal(result.stale, true);
    assert.equal(inserts, 0);
  });

  it('quiet: a markFailed that could not be written leaves ownership unknown, so nothing is counted', async () => {
    const { inserts } = await failingTick(async () => { throw new Error('db down'); });
    assert.equal(inserts, 0);
  });
});

describe('wiring', () => {
  it('the worker records both outcomes, and both webhooks check before queueing', () => {
    const w = lib('scan-worker.js');
    assert.match(w, /recordJobOutcome\(\{ sql, job, ok: true \}\)/);
    assert.match(w, /recordJobOutcome\(\{ sql, job, ok: false, scanResult, message: rawErrMsg, final: !willRetry \}\)/);
    assert.match(lib('github-events.js'), /checkWebhook\(\{ sql, host: 'github'/);
    assert.match(lib('events-push.js'), /isRerequest\(parsed, payload\) \? \{ skip: false \} : await checkWebhook/);
  });

  it('the queue store did not grow a second supersede path', () => {
    assert.doesNotMatch(lib('scan-queue-store.js'), /dead_repo_guard/);
  });
});
