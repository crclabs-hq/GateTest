'use strict';
// A scan killed by a deploy restart (2026-11-20): the SIGTERM hand-back (scan-shutdown.js ->
// releaseForShutdown) must requeue the row KEEPING ITS PLACE (oldest first), not count an attempt,
// and never let the old process overwrite the re-run. Runs on a real throwaway PostgreSQL.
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

suite('deploy recovery on a real PostgreSQL', () => {
  const { sql } = pg;
  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
  });
  after(() => { gate.useAdapterForTests(null); pg.stop(); });

  async function seed(n) {
    await sql`DELETE FROM scan_slots`;
    await sql`DELETE FROM scan_queue`;
    await store.ensureScanSlots(sql, { concurrency: 4 });
    for (let i = 0; i < n; i += 1) {
      await store.enqueueScan({ eventId: `r-${i}`, repository: `o/r${i}`, sha: String(i).repeat(40).slice(0, 40), ref: 'refs/heads/main', host: 'gluecron', metadata: { reason: 'push' }, sql });
      await sql`UPDATE scan_queue SET next_run_at = NOW() - make_interval(mins => ${n - i}) WHERE event_id = ${`r-${i}`}`;
    }
  }
  const claim = () => store.claimNextJobOutcome(sql, { concurrency: 4 });

  it('a released scan is claimed again FIRST (its place kept), not behind newer rows, and uses no attempt', async () => {
    await seed(3);
    const first = await claim();
    assert.equal(first.job.event_id, 'r-0');
    const out = await store.releaseForShutdown(first.job.id, sql, { claim: store.claimOf(first.job) });
    assert.equal(out.updated, true);
    const row = (await sql`SELECT status, attempts FROM scan_queue WHERE event_id = 'r-0'`)[0];
    assert.equal(row.status, 'queued');
    assert.equal(row.attempts, 0, 'a deploy never counts towards MAX_ATTEMPTS');
    const next = await claim();
    assert.equal(next.job.event_id, 'r-0', 'oldest first after the restart, within one tick');
  });

  it('CONTROL - rows that were never running keep their order', async () => {
    await seed(3);
    assert.equal((await claim()).job.event_id, 'r-0');
    assert.equal((await claim()).job.event_id, 'r-1');
  });

  it('never double-runs: a release by a process whose scan already finished touches nothing', async () => {
    await seed(1);
    const c = await claim();
    await store.markDone(c.job.id, { status: 'complete', totalIssues: 0, modules: [] }, sql, { claim: store.claimOf(c.job), host: 'gluecron' });
    const out = await store.releaseForShutdown(c.job.id, sql, { claim: store.claimOf(c.job) });
    assert.equal(out.updated, false);
    assert.notEqual((await sql`SELECT status FROM scan_queue WHERE event_id = 'r-0'`)[0].status, 'queued');
    assert.equal((await claim()).job, null);
  });
});
