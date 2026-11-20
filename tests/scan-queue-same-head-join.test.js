'use strict';
// The same-head join (2026-11-20). Merjax sends a push event and about a minute later a merge_gate
// arming request for one repository + sha + base; two scans of one head at once pushed
// crossFileTaint past the engine deadline on the 2-CPU box. The store's own claim and markDone run
// here against a real throwaway PostgreSQL (the heavy suite's helper); with none available the file
// reports "not checked" (GATETEST_REQUIRE_PG=1 makes that a failure).
// Callbacks stay ONE per group, under the chosen row (#9309, KI 163): Merjax rate-limits per repo and
// reads the newest row, so a burst of per-event callbacks could drop the real verdict.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const store = require('../website/app/lib/scan-queue-store.js');
const { runWorkerTick } = require('../website/app/lib/scan-worker.js');
const { buildGluecronPayload } = require('../website/app/lib/gluecron-callback.js');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');

const MIGRATIONS = path.join(__dirname, '..', 'website', 'migrations', 'schema');
const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# scan-queue-same-head-join: ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip ? describe : (name) => (required
  ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
  : it(name, { skip }, () => {}));

suite('same-head join on a real PostgreSQL', () => {
  const { sql } = pg;
  const HEAD = 'a'.repeat(40);
  const BASE = 'c'.repeat(40);
  const BASE2 = 'd'.repeat(40);
  const uid = (n) => `00000000-0000-4000-8000-${Buffer.from(n).toString('hex').padStart(12, '0').slice(-12)}`;

  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
  });
  after(() => { gate.useAdapterForTests(null); pg.stop(); });

  async function reset() {
    await sql`DELETE FROM scan_slots`;
    await sql`DELETE FROM scan_queue`;
    await store.ensureScanSlots(sql, { concurrency: 8 });
  }
  /** A Merjax event: push (derived id, no per-request signal) or merge_gate / rerequest (sender's own id). */
  const push = (n, o = {}) => store.enqueueScan({
    eventId: `q-${n}`, repository: 'o/r', sha: HEAD, ref: 'refs/heads/main', baseSha: BASE, host: 'gluecron',
    supersedes: false, metadata: { reason: 'push' }, sql, ...o,
  });
  const gateReq = (n, o = {}) => store.enqueueScan({
    eventId: `q-${n}`, repository: 'o/r', sha: HEAD, ref: 'refs/heads/main', baseSha: BASE, host: 'gluecron',
    supersedes: true, metadata: { eventId: uid(n), reason: 'merge_gate' }, sql, ...o,
  });
  const claim = () => store.claimNextJobOutcome(sql, { concurrency: 8 });
  const statusOf = async (n) => (await sql`SELECT status FROM scan_queue WHERE event_id = ${`q-${n}`}`)[0].status;
  const finish = (o, result = { status: 'complete', totalIssues: 0, modules: [] }) =>
    store.markDone(o.job.id, result, sql, { claim: store.claimOf(o.job), coalesce: true, host: 'gluecron' });

  /** Drain the queue with the real worker tick; every callback the worker sends is recorded. */
  async function drain(scanResult) {
    const scans = []; const sent = [];
    for (let i = 0; i < 6; i += 1) {
      const out = await runWorkerTick({
        sql, queueStore: store,
        runScan: async (job) => { scans.push(job.event_id); return scanResult; },
        sendCallback: async (a) => { sent.push(a); return { delivery: 'delivered', status: 200 }; },
      });
      if (out.idle || out.claimed === false) break;
    }
    return { scans, sent };
  }

  it('1 fires: a merge_gate event while the push row is QUEUED is one row, one scan, one answered group', async () => {
    await reset();
    await push('p1'); await gateReq('g1', { pullRequestNumber: undefined });
    const { scans, sent } = await drain({ status: 'complete', totalIssues: 0, modules: [] });
    assert.equal(scans.length, 1, 'the head is scanned once');
    assert.equal(sent.length, 1, 'one callback for the group');
    assert.equal(sent[0].eventId, uid('g1'), 'under the row that carries the host event id');
    assert.equal(await statusOf('p1'), 'done');
    assert.equal(await statusOf('g1'), 'done');
  });

  it('2 fires: the push row is RUNNING; the merge_gate event is not claimed, then is answered with its result', async () => {
    await reset();
    await push('p2');
    const first = await claim();
    assert.ok(first.job);
    await gateReq('g2');
    const second = await claim();
    assert.equal(second.job, null, 'the joined event is not claimed while its twin scans');
    assert.equal(await statusOf('g2'), 'queued');
    const out = await finish(first);
    assert.deepEqual(out.twins.map((t) => t.event_id), ['q-g2']);
    assert.equal(await statusOf('g2'), 'done');
    assert.equal((await claim()).job, null, 'nothing is left to scan');
  });

  it('3 control: the same head with a DIFFERENT base is a separate row and is scanned separately', async () => {
    await reset();
    await push('p3');
    const a = await claim();
    await gateReq('g3', { baseSha: BASE2 });
    const b = await claim();
    assert.ok(a.job && b.job, 'both run');
    assert.equal((await finish(a)).twins.length, 0);
  });

  it('4 control: the first row already COMPLETED: no join, the second event scans again', async () => {
    await reset();
    await push('p4');
    await finish(await claim());
    await gateReq('g4');
    const next = await claim();
    assert.ok(next.job, 'a completed verdict is Merjax\'s to reuse; our queue scans the new event');
    assert.equal(next.job.event_id, 'q-g4');
  });

  it('5 control: a different repository with the same sha does not join', async () => {
    await reset();
    await push('p5');
    const a = await claim();
    await gateReq('g5', { repository: 'o/other' });
    const b = await claim();
    assert.ok(a.job && b.job);
    assert.equal((await finish(a)).twins.length, 0);
  });

  it('control: a row that scans differently (api host, other tier, other metadata, not a host event) never joins', async () => {
    await reset();
    await push('p7');
    const a = await claim();
    await store.enqueueScan({ eventId: 'q-api', repository: 'o/r', sha: HEAD, baseSha: BASE, ref: 'refs/heads/main', host: 'api', metadata: { reason: 'push' }, sql });
    await gateReq('tier', { triggeredBy: 'api_key:9' });
    await gateReq('meta', { metadata: { eventId: uid('meta'), reason: 'merge_gate', paid: true } });
    await push('bare', { metadata: null });
    const claimed = [];
    for (let i = 0; i < 6; i += 1) { const o = await claim(); if (o.job) claimed.push(o.job.event_id); }
    assert.deepEqual(claimed.sort(), ['q-api', 'q-bare', 'q-meta', 'q-tier']);
    assert.equal((await finish(a)).twins.length, 0);
  });

  it('a failed primary releases the deferred event: it is scanned, not lost', async () => {
    await reset();
    await push('p8');
    const a = await claim();
    await gateReq('g8');
    assert.equal((await claim()).job, null);
    await store.markFailed(a.job.id, 'boom', true, sql, { claim: store.claimOf(a.job) });
    await sql`UPDATE scan_queue SET next_run_at = NOW() WHERE event_id = 'q-p8'`;
    const next = await claim();
    assert.ok(next.job, 'the group is claimable again');
    assert.equal(next.job.event_id, 'q-g8', 'merge_gate class goes first');
  });

  it('6 fires: the joined group receives the verdict buildGluecronPayload renders for the scanned result', async () => {
    const cut = { status: 'complete', totalIssues: 0, modules: [{ name: 'crossFileTaint', status: 'passed' }], partial: { cut: 1 }, engineMeta: { gateStatus: 'PASSED' } };
    const expected = buildGluecronPayload({ repository: 'o/r', sha: HEAD, ref: 'refs/heads/main', scanResult: cut, eventId: uid('g6') });
    await reset();
    await push('p6'); await gateReq('g6');
    const { sent } = await drain(cut);
    assert.equal(sent.length, 1);
    const got = buildGluecronPayload({ ...sent[0] });
    assert.equal(got.status, expected.status, 'the joined event hears the same status as a scan of its own would give');
    assert.equal(got.eventId, expected.eventId);
  });
});
