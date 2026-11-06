// =============================================================================
// THE ADOPTION-EVENTS PURGE ON A REAL POSTGRES (GT-D.1, Craig 2026-10-27:
// "privacy OK, 13 months retention")
// =============================================================================
// tests/adoption-retention.test.js proves the purge through a fake `sql`. A
// wrong comparison, a missing cast or a marker that lets two ticks both run
// still passes those. This file runs the job's OWN exported functions against
// a real throwaway PostgreSQL (tests/helpers/pg-local.js: initdb + a private
// unix socket, untyped parameters like the Neon driver):
//   - purge boundary: a row 14 months old is deleted, one 12 months old stays
//   - bounded batches: a backlog larger than one run's bound is deleted over
//     several runs, never in one statement
//   - daily cadence: the purge does not run twice in one day; it runs again
//     after a day; a failed run is retried after an hour, not at once
//   - two overlapping ticks: exactly one is handed the run
// Without PostgreSQL 16+ the file is SKIPPED with "not checked: <reason>"
// (and fails under GATETEST_REQUIRE_PG=1); it never passes silently.
// =============================================================================

'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { startLocalPg } = require('../helpers/pg-local');
const { runAdoptionRetention, purgeAdoptionEvents, JOB } = require('../../website/app/lib/adoption-retention-job.js');
const { ensureSchema, weekStartOf } = require('../../website/app/lib/adoption-events.js');
const { ensureMaintenanceTable, claimRun, finishRun, DAY_MS, HOUR_MS } = require('../../website/app/lib/maintenance-runs.js');
const { ADOPTION_RETENTION_MONTHS, retentionCutoff } = require('../../website/app/lib/adoption-retention.js');
const path = require('node:path');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');
const { closePools } = require('../../website/app/lib/db-driver');
const MIGRATIONS = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# adoption-retention-real-postgres: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

suite('the adoption-events purge on a real PostgreSQL', () => {
  const { sql } = pg;
  const NOW = new Date('2026-10-27T12:00:00.000Z');

  after(async () => { gate.useAdapterForTests(null); await closePools(); pg.stop(); });
  before(async () => {
    assert.equal(ADOPTION_RETENTION_MONTHS, 13, 'the row ages below are written for a 13-month window');
    // maintenance_runs belongs to the migration runner (ADR-003 stage 3): build the database with it.
    const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    assert.notEqual((await runMigrations(adapter, MIGRATIONS)).status, 'not_checked');
    gate.useAdapterForTests(adapter);
    await ensureSchema(sql);
    await ensureMaintenanceTable(sql);
  });
  beforeEach(async () => {
    await sql`TRUNCATE adoption_events RESTART IDENTITY`;
    await sql`TRUNCATE maintenance_runs`;
  });

  /** A row `months` calendar months before NOW (stored, as production does, at its week start). */
  async function seed(months, event = 'playground', n = 1) {
    const at = weekStartOf(retentionCutoff(NOW, months));
    for (let i = 0; i < n; i++) {
      await sql`INSERT INTO adoption_events (event, channel, subject, occurred_at)
        VALUES (${event}, 'badge', NULL, ${at}::timestamptz)`;
    }
  }
  const count = async () => (await sql`SELECT COUNT(*)::int AS n FROM adoption_events`)[0].n;
  const marker = async () => (await sql`SELECT last_status, last_detail FROM maintenance_runs WHERE job = ${JOB}`)[0];

  it('boundary: a row 14 months old is deleted, a row 12 months old stays', async () => {
    await seed(14, 'install');
    await seed(12, 'install');
    const r = await purgeAdoptionEvents({ sql, now: NOW });
    assert.equal(r.state, 'checked');
    assert.equal(r.deleted, 1);
    const left = await sql`SELECT occurred_at FROM adoption_events`;
    assert.equal(left.length, 1);
    assert.ok(new Date(left[0].occurred_at) > retentionCutoff(NOW), 'the survivor is inside the window');
  });

  it('boundary: a row exactly on the cutoff stays (older-than, not at-or-older)', async () => {
    const exactly = retentionCutoff(NOW).toISOString();
    await sql`INSERT INTO adoption_events (event, channel, occurred_at) VALUES ('playground', 'badge', ${exactly}::timestamptz)`;
    const r = await purgeAdoptionEvents({ sql, now: NOW });
    assert.equal(r.deleted, 0);
    assert.equal(await count(), 1);
  });

  it('control (positive): the boundary test above would fail if the purge deleted nothing', async () => {
    await seed(30, 'install', 3);
    const r = await purgeAdoptionEvents({ sql, now: NOW });
    assert.equal(r.deleted, 3);
    assert.equal(await count(), 0);
  });

  it('an empty table is "checked, nothing to delete", not a failure', async () => {
    const r = await purgeAdoptionEvents({ sql, now: NOW });
    assert.deepEqual([r.state, r.deleted, r.more], ['checked', 0, false]);
  });

  it('bounded: a backlog over the batch bound is deleted in batches, and a bounded run says "more"', async () => {
    await seed(20, 'playground', 25);
    await seed(1, 'playground', 2);
    const first = await purgeAdoptionEvents({ sql, now: NOW, batchRows: 10, maxBatches: 2 });
    assert.deepEqual([first.deleted, first.more], [20, true]);
    assert.equal(await count(), 7);
    const second = await purgeAdoptionEvents({ sql, now: NOW, batchRows: 10, maxBatches: 2 });
    assert.deepEqual([second.deleted, second.more], [5, false]);
    assert.equal(await count(), 2, 'only the in-window rows are left');
  });

  it('cadence: the purge does not run twice in one day; it runs again after a day', async () => {
    await seed(20, 'playground', 2);
    const first = await runAdoptionRetention({ sql, now: NOW });
    assert.deepEqual([first.ran, first.state, first.deleted], [true, 'checked', 2]);
    assert.equal((await marker()).last_status, 'ok');

    await seed(20, 'playground', 1); // a stale row that appears later the same day
    const later = await runAdoptionRetention({ sql, now: new Date(NOW.getTime() + 6 * HOUR_MS) });
    assert.deepEqual([later.ran, later.state], [false, 'skipped']);
    assert.equal(await count(), 1, 'the second call the same day deleted nothing');

    const nextDay = await runAdoptionRetention({ sql, now: new Date(NOW.getTime() + DAY_MS + 60000) });
    assert.deepEqual([nextDay.ran, nextDay.deleted], [true, 1]);
    assert.equal(await count(), 0);
  });

  it('cadence: a run cut short by its bound continues on the very next tick', async () => {
    await seed(20, 'playground', 12);
    const bounded = { sql, batchRows: 5, maxBatches: 1 };
    const a = await runAdoptionRetention({ ...bounded, now: NOW });
    assert.deepEqual([a.ran, a.deleted, a.more], [true, 5, true]);
    assert.equal((await marker()).last_status, 'partial');
    const b = await runAdoptionRetention({ ...bounded, now: new Date(NOW.getTime() + 5 * 60000) });
    assert.deepEqual([b.ran, b.deleted], [true, 5]);
  });

  it('failure: a failed run is recorded as an error, and retried after an hour, not at once', async () => {
    await claimRun(sql, JOB, { now: NOW });
    await finishRun(sql, JOB, { status: 'error', detail: { state: 'not_checked' }, now: NOW });
    await seed(20, 'playground', 1);
    const soon = await runAdoptionRetention({ sql, now: new Date(NOW.getTime() + 5 * 60000) });
    assert.deepEqual([soon.ran, soon.state], [false, 'skipped']);
    const afterHour = await runAdoptionRetention({ sql, now: new Date(NOW.getTime() + HOUR_MS + 60000) });
    assert.deepEqual([afterHour.ran, afterHour.deleted], [true, 1]);
  });

  it('two overlapping ticks: exactly one is handed the run', async () => {
    const claims = await Promise.all(Array.from({ length: 8 }, () => claimRun(sql, JOB, { now: NOW })));
    assert.equal(claims.filter(Boolean).length, 1);
  });

  it('the cutoff is the same instant the SQL compares against (12 months stays, 14 deleted, across a month-end)', async () => {
    const monthEnd = new Date('2026-03-31T00:30:00.000Z');
    await sql`INSERT INTO adoption_events (event, channel, occurred_at) VALUES ('install', 'cli', '2025-02-28T01:00:00Z')`; // after the cutoff: stays
    await sql`INSERT INTO adoption_events (event, channel, occurred_at) VALUES ('install', 'cli', '2025-02-24T00:00:00Z')`; // before the cutoff: deleted
    const r = await purgeAdoptionEvents({ sql, now: monthEnd });
    assert.equal(r.cutoff, '2025-02-28T00:30:00.000Z');
    assert.equal(r.deleted, 1);
    assert.equal(await count(), 1);
  });
});
