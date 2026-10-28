'use strict';
/**
 * The adoption-events purge (GT-D.1; Craig 2026-10-27: "privacy OK, 13 months
 * retention"). Deletes `adoption_events` rows older than the window in
 * adoption-retention.js, in bounded batches, and runs once a day from the
 * watches tick (the box's existing five-minute timer; no new timer or cron).
 *
 * THREE STATES (Doctrine #1). Nothing here says "done" for work it did not do:
 *   purgeAdoptionEvents  { state: 'checked', deleted, more, cutoff }
 *                        | { state: 'not_checked', reason }
 *   runAdoptionRetention { ran: true, state: 'checked' | 'not_checked', ... }
 *                        | { ran: false, state: 'skipped', reason }     (not due)
 *                        | { ran: false, state: 'not_checked', reason } (could not run)
 * A failure is logged AND returned, and the tick puts it in its JSON.
 *
 * Bounded: each statement deletes at most BATCH_ROWS rows (a LIMIT subquery,
 * FOR UPDATE SKIP LOCKED so a concurrent writer is never waited on) and a run
 * issues at most MAX_BATCHES of them. A backlog bigger than that is marked
 * 'partial' and the next tick continues; it never holds one long lock.
 *
 * Callers inject the tagged-template `sql` (tests; the tick passes its own).
 */

const { ADOPTION_RETENTION_MONTHS, retentionCutoff } = require('./adoption-retention');
const { ensureSchemaOnce } = require('./adoption-events');
const { ensureMaintenanceTable, claimRun, finishRun } = require('./maintenance-runs');

const JOB = 'adoption_events_purge';
const BATCH_ROWS = 5000;
const MAX_BATCHES = 10;

/**
 * One bounded purge. Never throws.
 * @param {{ sql: Function, now?: Date|number, batchRows?: number, maxBatches?: number }} opts
 */
async function purgeAdoptionEvents(opts) {
  try {
    if (!opts || typeof opts.sql !== 'function') return { state: 'not_checked', reason: 'no-database' };
    const sql = opts.sql;
    const batchRows = opts.batchRows || BATCH_ROWS;
    const maxBatches = opts.maxBatches || MAX_BATCHES;
    await ensureSchemaOnce(sql, { sql });
    const cutoff = retentionCutoff(opts.now || new Date()).toISOString();
    let deleted = 0;
    let more = false;
    for (let i = 0; i < maxBatches; i++) {
      const rows = await sql`WITH doomed AS (
          SELECT id FROM adoption_events
          WHERE occurred_at < ${cutoff}::timestamptz
          LIMIT ${batchRows}::int
          FOR UPDATE SKIP LOCKED
        ), gone AS (
          DELETE FROM adoption_events a USING doomed d WHERE a.id = d.id RETURNING 1
        )
        SELECT COUNT(*)::int AS n FROM gone`;
      const n = rows && rows[0] ? Number(rows[0].n) || 0 : 0;
      deleted += n;
      more = n >= batchRows; // a full batch: there may be more, and the bound says stop
      if (!more) break;
    }
    return { state: 'checked', deleted, more, cutoff, months: ADOPTION_RETENTION_MONTHS };
  } catch (err) { // error-ok: reported (logged here, returned to the tick), never thrown into it
    const reason = err && err.message ? err.message : String(err);
    console.warn('[adoption-retention] purge failed:', reason);
    return { state: 'not_checked', reason: `purge-failed: ${reason}` };
  }
}

/**
 * The daily gate around the purge. At most one run a day (the DB marker, so a
 * restart or a second instance cannot repeat it); a failed run is retried
 * after an hour; a run cut short by its bound continues on the next tick.
 * Never throws.
 * @param {{ sql: Function, now?: Date|number }} opts
 */
async function runAdoptionRetention(opts) {
  try {
    if (!opts || typeof opts.sql !== 'function') return { ran: false, state: 'not_checked', reason: 'no-database' };
    const now = opts.now ? new Date(opts.now) : new Date();
    await ensureMaintenanceTable(opts.sql);
    if (!(await claimRun(opts.sql, JOB, { now }))) {
      return { ran: false, state: 'skipped', reason: 'not due (ran within the last day)' };
    }
    const result = await purgeAdoptionEvents({ ...opts, now });
    const status = result.state !== 'checked' ? 'error' : (result.more ? 'partial' : 'ok');
    try {
      await finishRun(opts.sql, JOB, { status, detail: result, now: new Date() });
    } catch (err) { // error-ok: the purge result still reaches the caller; the stale marker retries by the hour gate
      console.warn('[adoption-retention] could not record the run:', err && err.message ? err.message : err);
    }
    return { ran: true, ...result };
  } catch (err) { // error-ok: reported as not_checked, never thrown into the tick
    const reason = err && err.message ? err.message : String(err);
    console.warn('[adoption-retention] run failed:', reason);
    return { ran: false, state: 'not_checked', reason: `run-failed: ${reason}` };
  }
}

module.exports = { purgeAdoptionEvents, runAdoptionRetention, JOB, BATCH_ROWS, MAX_BATCHES };
