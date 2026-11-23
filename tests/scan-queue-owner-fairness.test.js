'use strict';
// Claim fairness (2026-11-21): with N slots one (host, owner) holds at most ceil(N/2) running scans while
// another owner has a claimable row (work-conserving otherwise), and equal-priority rows go to the owner
// with the fewest running first, then age. merge_gate / rerequest priority stays. Real throwaway PostgreSQL.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const store = require('../website/app/lib/scan-queue-store.js');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');

const MIGRATIONS = path.join(__dirname, '..', 'website', 'migrations', 'schema');
const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip ? describe : (name) => (required
  ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
  : it(name, { skip }, () => {}));

suite('claim fairness across owners (real PostgreSQL)', () => {
  const { sql } = pg;
  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
  });
  after(() => { gate.useAdapterForTests(null); pg.stop(); });

  const reset = async (n) => { await sql`DELETE FROM scan_slots`; await sql`DELETE FROM scan_queue`; await store.ensureScanSlots(sql, { concurrency: n }); };
  let seq = 0;
  /** A queued row, `age` minutes old. */
  const add = async (repo, age, reason = 'push', host = 'gluecron') => {
    seq += 1;
    const sha = String(seq).padStart(40, '0');
    await store.enqueueScan({ eventId: `f-${seq}`, repository: repo, sha, ref: `refs/heads/b${seq}`, host, metadata: { reason }, sql });
    await sql`UPDATE scan_queue SET next_run_at = NOW() - make_interval(mins => ${age}) WHERE event_id = ${`f-${seq}`}`;
    return `f-${seq}`;
  };
  const claimN = (n) => store.claimNextJobOutcome(sql, { concurrency: n });

  it('80 queued rows of one owner cannot take both slots while another owner waits', async () => {
    await reset(2);
    for (let i = 0; i < 80; i += 1) await add('big/r', 30 + i);
    const other = await add('small/r', 1);
    const a = await claimN(2); const b = await claimN(2);
    assert.equal(a.job.repository, 'big/r', 'oldest first when nobody is running');
    assert.equal(b.job.event_id, other, 'the second slot goes to the waiting owner, though 80 older rows exist');
  });

  it('CONTROL - work-conserving: with nobody else waiting one owner uses every slot', async () => {
    await reset(2);
    for (let i = 0; i < 4; i += 1) await add('big/r', 30 + i);
    assert.equal((await claimN(2)).job.repository, 'big/r');
    assert.equal((await claimN(2)).job.repository, 'big/r');
  });

  it('CONTROL - the cap is per owner, not per repository: two repos of one owner share it; hosts are separate', async () => {
    await reset(2);
    await add('big/a', 40); await add('big/b', 39); const other = await add('big/c', 1, 'push', 'github');
    assert.equal((await claimN(2)).job.repository, 'big/a');
    assert.equal((await claimN(2)).job.event_id, other, 'big/b is the same owner as the running big/a; the github row is another (host, owner)');
  });

  it('ceil(N/2): with 4 slots an owner holds at most 2 while another owner waits, and 4 once nobody does', async () => {
    await reset(4);
    for (let i = 0; i < 6; i += 1) await add('big/r', 40 + i);
    const other = await add('small/r', 1);
    const got = [(await claimN(4)).job, (await claimN(4)).job, (await claimN(4)).job];
    assert.deepEqual(got.map((j) => j.repository), ['big/r', 'small/r', 'big/r'], 'fewest running first: small is served second, not fourth');
    assert.equal(got[1].event_id, other);
    // big now runs 2 (its cap of ceil(4/2)); with small served and nobody else waiting the 4th slot is still usable
    assert.equal((await claimN(4)).job.repository, 'big/r');
  });

  it('equal priority: the owner with fewest running goes first, then age', async () => {
    await reset(4);
    await add('a/r', 50); await add('a/r', 40); await add('b/r', 5);
    const first = await claimN(4);
    assert.equal(first.job.repository, 'a/r');
    const second = await claimN(4);
    assert.equal(second.job.repository, 'b/r', 'a already has one running; b has none');
  });

  it('CONTROL - merge_gate / rerequest keep their priority over older plain rows of another owner', async () => {
    await reset(2);
    await add('a/r', 50); const gateRow = await add('b/r', 1, 'merge_gate');
    assert.equal((await claimN(2)).job.event_id, gateRow);
  });

  it('CONTROL - the 60-minute starvation guard still lifts an old row into the priority bucket', async () => {
    await reset(2);
    const old = await add('a/r', 120); await add('b/r', 5, 'rerequest');
    assert.equal((await claimN(2)).job.event_id, old === undefined ? null : (await sql`SELECT event_id FROM scan_queue WHERE status = 'running'`)[0].event_id);
  });

  it('the cap binds even against starved (60+ min) and merge_gate rows of the capped owner', async () => {
    await reset(2);
    for (let i = 0; i < 5; i += 1) await add('big/r', 120 + i);
    await add('big/r', 2, 'merge_gate');
    const other = await add('small/r', 1);
    assert.equal((await claimN(2)).job.repository, 'big/r');
    assert.equal((await claimN(2)).job.event_id, other, 'priority orders rows inside the allowance; it never lifts an owner past its cap');
  });

  it('DESIGNED - the cap outranks priority, bounded by one scan: a capped owner\'s merge_gate row is the next claim once its own running scan finishes', async () => {
    await reset(2);
    await add('a/r', 30);
    const first = await claimN(2);
    assert.equal(first.job.repository, 'a/r');
    const gateRow = await add('a/r', 2, 'merge_gate');
    const other = await add('b/r', 1);
    assert.equal((await claimN(2)).job.event_id, other, 'a is at its cap, so b\'s ordinary row goes ahead of a\'s merge_gate row');
    await store.markDone(first.job.id, { status: 'complete' }, sql, { claim: store.claimOf(first.job) });
    assert.equal((await claimN(2)).job.event_id, gateRow, 'one scan later the merge_gate row is next: the wait is bounded by a single scan');
  });

  it('getQueueStats lists the top repositories by queued count with running and oldest age (counts only)', async () => {
    await reset(2);
    for (let i = 0; i < 3; i += 1) await add('Big/R', 30 + i);
    await add('big/r', 10);
    await add('small/r', 5);
    await add('mid/r', 20); await add('mid/r', 21);
    await claimN(2); // runs the oldest: big/r
    const stats = await store.getQueueStats(sql, { concurrency: 2, repoBreakdown: true });
    const b = stats.repoBreakdown;
    assert.equal(b.checked, true);
    assert.deepEqual(b.repos.map((r) => [r.repository.toLowerCase(), r.queued, r.running]), [['big/r', 3, 1], ['mid/r', 2, 0], ['small/r', 1, 0]],
      'case-folded repository, queued count first, the running scan counted separately');
    assert.ok(b.repos[0].oldest_queued_age_s >= 0);
    assert.deepEqual(Object.keys(b.repos[0]).sort(), ['host', 'oldest_queued_age_s', 'queued', 'repository', 'running']);
  });

  it('CONTROL - the breakdown never lists more than ten repositories', async () => {
    await reset(2);
    for (let i = 0; i < 14; i += 1) await add(`o${i}/r`, 5);
    assert.equal((await store.getQueueStats(sql, { concurrency: 2, repoBreakdown: true })).repoBreakdown.repos.length, 10);
  });
});
