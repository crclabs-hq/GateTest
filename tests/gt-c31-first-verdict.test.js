'use strict';
// GT-C.31: install-time first verdict. An installation webhook enqueues ONE quick scan per repository at the top
// claim priority, stamps install_received_at / enqueued_at (and markDone stamps first_verdict_at), and the
// measurement script reports p50/p90 or NOT CHECKED. Control pair: a push is not an install (null, ordinary path).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const inst = require('../src/core/scan-queue-install.js');
const store = require('../website/app/lib/scan-queue-store.js');
const { verifyGitHubSignature } = require('../website/app/lib/github-signature.js');
const ttfv = require('../scripts/ops/time-to-first-verdict.js');

const SECRET = 'whsec_test';
const SHA = 'a'.repeat(40);
const sign = (body) => `sha256=${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
const T0 = Date.parse('2026-12-10T10:00:00.000Z');

function harness({ headStatus = 200 } = {}) {
  const calls = { enqueued: [], statuses: [], fetched: [] };
  const queueStore = {
    INSTALL_REASON: store.INSTALL_REASON,
    enqueueScan: async (a) => { calls.enqueued.push(a); return { duplicate: false, id: calls.enqueued.length, superseded: 0, supersededIds: [] }; },
  };
  const fetchImpl = async (url) => {
    calls.fetched.push(url);
    if (/\/commits\//.test(url)) return { status: headStatus, json: async () => ({ sha: SHA }) };
    if (/\/repos\/[^/]+\/[^/]+$/.test(url)) return { status: 200, json: async () => ({ default_branch: 'trunk' }) };
    return { status: 202, json: async () => ({}) };
  };
  const githubApp = { getInstallationToken: async () => 'ghs_x' };
  const postCommitStatus = async (a) => { calls.statuses.push(a); return { ok: true }; };
  let tick = 0;
  const now = () => T0 + (tick++) * 1000;
  const run = (eventType, payload, over = {}) => {
    const rawBody = JSON.stringify(payload);
    return inst.processInstallEvent({
      rawBody, eventType, delivery: 'd-1', signatureHeader: sign(rawBody), env: { GITHUB_WEBHOOK_SECRET: SECRET },
      sql: () => {}, queueStore, fetchImpl, baseUrl: 'https://example.test', githubApp, postCommitStatus, verifyGitHubSignature, now, ...over,
    });
  };
  return { calls, run };
}

describe('install event -> first scan', () => {
  it('installation.created enqueues quick at install priority and stamps the timestamps', async () => {
    const h = harness();
    const r = await h.run('installation', { action: 'created', installation: { id: 77 }, repositories: [{ full_name: 'acme/web', private: true }] });
    assert.equal(r.status, 202);
    assert.equal(r.body.queued, 1);
    const e = h.calls.enqueued[0];
    assert.equal(e.repository, 'acme/web');
    assert.equal(e.sha, SHA);
    assert.equal(e.ref, 'refs/heads/trunk');
    assert.equal(e.host, 'github');
    assert.equal(e.metadata.reason, 'install');
    assert.equal(e.metadata.reason, store.INSTALL_REASON);
    assert.equal(e.metadata.suite, 'quick');
    assert.equal(e.metadata.tier, 'quick');
    assert.equal(e.metadata.installationId, 77);
    assert.equal(e.metadata.repoVisibility, 'private');
    assert.equal(e.metadata.install_received_at, new Date(T0).toISOString());
    assert.ok(Date.parse(e.metadata.enqueued_at) >= Date.parse(e.metadata.install_received_at));
    assert.equal(h.calls.statuses.length, 1);
    assert.equal(h.calls.statuses[0].state, 'pending');
    assert.equal(h.calls.statuses[0].sha, SHA);
  });

  it('installation_repositories.added enqueues each added repo; removed is ignored', async () => {
    const h = harness();
    const r = await h.run('installation_repositories', { action: 'added', installation: { id: 5 }, repositories_added: [{ full_name: 'a/one' }, { full_name: 'a/two' }] });
    assert.equal(r.body.queued, 2);
    assert.deepEqual(h.calls.enqueued.map((x) => x.repository), ['a/one', 'a/two']);
    assert.equal(h.calls.enqueued[0].metadata.repoVisibility, undefined, 'unstated visibility is never guessed');
    const h2 = harness();
    const r2 = await h2.run('installation_repositories', { action: 'removed', installation: { id: 5 }, repositories_removed: [{ full_name: 'a/one' }] });
    assert.equal(r2.status, 204);
    assert.equal(h2.calls.enqueued.length, 0);
  });

  it('control: a push is not an install (null, falls through) and a bad signature is 401', async () => {
    const h = harness();
    assert.equal(await h.run('push', { ref: 'refs/heads/main' }), null);
    const body = JSON.stringify({ action: 'created', installation: { id: 1 }, repositories: [{ full_name: 'a/b' }] });
    const r = await h.run('installation', {}, { rawBody: body, signatureHeader: 'sha256=00' });
    assert.equal(r.status, 401);
    assert.equal(h.calls.enqueued.length, 0);
  });

  it('bounds the rows one install may enqueue and says how many were skipped', async () => {
    const h = harness();
    const repositories = Array.from({ length: 14 }, (_, i) => ({ full_name: `a/r${i}` }));
    const r = await h.run('installation', { action: 'created', installation: { id: 9 }, repositories });
    assert.equal(r.body.queued, inst.MAX_INSTALL_REPOS);
    assert.equal(r.body.skipped, 4);
  });

  it('an unreadable head is reported, never faked: nothing queued, 502 so it can be redelivered', async () => {
    const h = harness({ headStatus: 404 });
    const r = await h.run('installation', { action: 'created', installation: { id: 3 }, repositories: [{ full_name: 'a/b' }] });
    assert.equal(r.status, 502);
    assert.equal(r.body.queued, 0);
    assert.match(r.body.results[0].reason, /head unreadable/);
    assert.equal(h.calls.enqueued.length, 0);
  });
});

describe('claim SQL literal', () => {
  it('the bucket -2 literal in the claim equals INSTALL_REASON', () => {
    const src = require('node:fs').readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'scan-queue-store.js'), 'utf8');
    assert.equal(store.INSTALL_REASON, 'install');
    assert.ok(src.includes(`metadata->>'reason' = '${store.INSTALL_REASON}' /* = INSTALL_REASON`), 'claim must rank the install reason first');
  });
});

describe('time-to-first-verdict script', () => {
  const row = (rec, enq, fin) => ({ metadata: { install_received_at: new Date(T0 + rec).toISOString(), enqueued_at: new Date(T0 + enq).toISOString(), first_verdict_at: new Date(T0 + fin).toISOString() } });
  it('reports p50 and p90 from the stamped rows', () => {
    const rows = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((s) => row(0, 1000, s * 1000));
    const r = ttfv.summarize(rows);
    assert.equal(r.status, 'MEASURED');
    assert.equal(r.p50_ms, 50000);
    assert.equal(r.p90_ms, 90000);
    assert.equal(r.withinTarget, true);
  });
  it('control: empty or unstamped data is NOT CHECKED, never a pass', async () => {
    assert.equal(ttfv.summarize([]).status, 'NOT CHECKED');
    assert.equal(ttfv.summarize([{ metadata: { install_received_at: 'x' } }, { metadata: null }]).status, 'NOT CHECKED');
    const out = await ttfv.runCli([], {}, {});
    assert.equal(out.exitCode, 2);
    const empty = await ttfv.runCli([], {}, { sql: async () => [] });
    assert.equal(empty.exitCode, 2);
    const ok = await ttfv.runCli([], {}, { sql: async () => [row(0, 500, 4000)] });
    assert.equal(ok.exitCode, 0);
  });
});

describe('claim priority and first_verdict_at stamp (real PostgreSQL)', () => {
  const { startLocalPg } = require('./helpers/pg-local');
  const { runMigrations } = require('../website/app/lib/migrate/runner');
  const { fromUrl } = require('../website/app/lib/migrate/adapter');
  const gate = require('../website/app/lib/migrate/require-schema');
  const pg = startLocalPg();
  const skip = pg.available ? false : `not checked: ${pg.reason}`;
  before(async () => {
    if (skip) return;
    await runMigrations(fromUrl(pg.url), path.join(__dirname, '..', 'website', 'migrations', 'schema'));
    gate.useAdapterForTests(fromUrl(pg.url));
  });
  after(() => { if (!skip) { gate.useAdapterForTests(null); pg.stop(); } });

  it('an install row outranks a fresh merge_gate row and markDone stamps first_verdict_at', { skip }, async () => {
    const { sql } = pg;
    await sql`DELETE FROM scan_slots`; await sql`DELETE FROM scan_queue`; await store.ensureScanSlots(sql, { concurrency: 8 });
    const add = (id, repo, metadata) => store.enqueueScan({ eventId: id, repository: repo, sha: id.padEnd(40, '0'), ref: 'refs/heads/main', host: 'github', metadata, sql });
    await add('mg', 'o1/r', { reason: 'merge_gate' });
    await add('in', 'o2/r', { reason: 'install', suite: 'quick', tier: 'quick' });
    const claimed = (await store.claimNextJobOutcome(sql, { concurrency: 8 })).job;
    assert.equal(claimed.event_id, 'in');
    await store.markDone(claimed.id, { findings: [] }, sql, { claim: { attempts: claimed.attempts } });
    const [done] = await sql`SELECT metadata FROM scan_queue WHERE event_id = 'in'`;
    const meta = (r) => (typeof r.metadata === 'string' ? JSON.parse(r.metadata) : r.metadata);
    assert.match(meta(done).first_verdict_at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    const [other] = await sql`SELECT metadata FROM scan_queue WHERE event_id = 'mg'`;
    assert.equal(meta(other).first_verdict_at, undefined);
  });
});
