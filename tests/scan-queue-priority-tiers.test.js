'use strict';
// Claim priority survives a backlog (KI 162, 2026-11-21). The 60-minute starvation guard used to promote EVERY
// ordinary row older than 60 minutes into the merge_gate class, so a backlog of hours-old pushes outranked a fresh
// armed head. Three tiers now: merge_gate / rerequest, then starved ordinary, then ordinary, each oldest first,
// with one claim in FAIRNESS_EVERY going to the oldest starved row so tier 1 cannot starve tier 2 forever.
// Real throwaway PostgreSQL: the ordering is the SQL's.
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
const N = 32; // slots: plenty, so these tests judge ordering, never capacity

suite('claim tiers survive a backlog (real PostgreSQL)', () => {
  const { sql } = pg;
  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
  });
  after(() => { gate.useAdapterForTests(null); pg.stop(); });

  const reset = async () => { await sql`DELETE FROM scan_slots`; await sql`DELETE FROM scan_queue`; await store.ensureScanSlots(sql, { concurrency: N }); };
  let seq = 0;
  // One owner per row, so the per-owner cap never confounds an ordering assertion.
  const add = async (age, reason = 'push', owner = `o${seq + 1}`) => {
    seq += 1;
    const id = `t-${seq}`;
    await store.enqueueScan({ eventId: id, repository: `${owner}/r`, sha: String(seq).padStart(40, '0'), ref: `refs/heads/b${seq}`, host: 'gluecron', metadata: { reason }, sql });
    await sql`UPDATE scan_queue SET next_run_at = NOW() - make_interval(mins => ${age}) WHERE event_id = ${id}`;
    return id;
  };
  const claim = async () => (await store.claimNextJobOutcome(sql, { concurrency: N })).job;

  it('100 ordinary rows 3 hours old do not outrank a fresh merge_gate row', async () => {
    await reset();
    for (let i = 0; i < 100; i += 1) await add(180 + i);
    const mg = await add(0, 'merge_gate');
    assert.equal((await claim()).event_id, mg);
  });

  it('tiers in order: merge_gate and rerequest, then starved (oldest first), then ordinary (oldest first)', async () => {
    await reset();
    const ord10 = await add(10); const ord20 = await add(20);
    const st120 = await add(120); const st180 = await add(180);
    const mg = await add(1, 'merge_gate'); const rr = await add(2, 'rerequest');
    const got = [];
    for (let i = 0; i < 6; i += 1) got.push((await claim()).event_id);
    assert.deepEqual(got, [rr, mg, st180, st120, ord20, ord10]);
  });

  it('CONTROL - nothing starved, nothing merge_gate: plain oldest first', async () => {
    await reset();
    const a = await add(5); const b = await add(30); const c = await add(15);
    assert.deepEqual([(await claim()).event_id, (await claim()).event_id, (await claim()).event_id], [b, c, a]);
  });

  it('a starved row is claimed within FAIRNESS_EVERY claims while merge_gate rows keep arriving', async () => {
    await reset();
    const starved = new Set();
    for (let i = 0; i < 4; i += 1) starved.add(await add(300 + i));
    const kinds = [];
    for (let i = 0; i < 12; i += 1) {
      await add(0, 'merge_gate');
      kinds.push(starved.has((await claim()).event_id) ? 'S' : 'M');
    }
    const every = store.FAIRNESS_EVERY;
    assert.ok(Number.isInteger(every) && every >= 2);
    assert.ok(kinds.slice(0, every).includes('S'), `a starved claim in the first ${every}: ${kinds.join('')}`);
    assert.ok(!kinds.join('').includes('M'.repeat(every)), `no ${every} merge_gate claims in a row: ${kinds.join('')}`);
    assert.ok(kinds.includes('M'), 'merge_gate still gets the rest');
  });

  it('the per-owner rule holds inside the merge_gate tier: the owner with fewer running goes first', async () => {
    await reset();
    await add(0, 'merge_gate', 'big'); await add(0, 'merge_gate', 'big');
    assert.equal((await claim()).repository, 'big/r'); // now running
    const small = await add(0, 'merge_gate', 'small');
    await sql`UPDATE scan_queue SET next_run_at = NOW() WHERE event_id <> ${small} AND status = 'queued'`;
    await sql`UPDATE scan_queue SET next_run_at = NOW() + interval '1 second' WHERE event_id = ${small}`;
    await sql`SELECT pg_sleep(1.1)`;
    assert.equal((await claim()).event_id, small);
  });

  it('concurrent claims never return the same row', async () => {
    await reset();
    for (let i = 0; i < 6; i += 1) await add(200 + i);
    await add(0, 'merge_gate');
    const claims = 5; const rows = 7;
    const jobs = (await Promise.all(Array.from({ length: claims }, () => claim()))).filter(Boolean);
    assert.equal(new Set(jobs.map((j) => j.id)).size, jobs.length, 'every claim returned a distinct row');
    assert.equal(jobs.length, Math.min(claims, rows), 'every claim got a row');
  });
});
