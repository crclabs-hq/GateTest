'use strict';
/**
 * The last-run marker for a periodic maintenance job that rides an existing
 * scheduler tick (the box's systemd timers call /api/watches/tick every five
 * minutes; nothing else fires scheduled work, KI #41).
 *
 * The marker is a ROW, never a variable: the control plane is horizontally
 * scaled, two ticks can overlap, and a process restart must not make a daily
 * job run every five minutes. `claimRun` is one atomic upsert, so of any
 * number of concurrent callers exactly one is handed the run.
 *
 *   maintenance_runs(job, last_started_at, last_finished_at, last_status, last_detail)
 *
 * last_status: 'running' | 'ok' | 'partial' | 'error'
 *   ok       due again after `minIntervalMs` (a day)
 *   partial  the job stopped at its per-run bound with work left: due at once
 *   error    due again after `retryAfterMs` (an hour): visible, not a hot loop
 *   running  a crashed run: due again after `retryAfterMs`
 *
 * Callers inject the tagged-template `sql` (tests; production passes the Neon one).
 */

const { assertSchema } = require('./migrate/require-schema');

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const STATUSES = Object.freeze(['running', 'ok', 'partial', 'error']);

/** The table is owned by website/migrations/schema (ADR-003); a database behind it throws schema_not_checked. */
async function ensureMaintenanceTable() {
  await assertSchema(1);
}

/**
 * Take the run if the job is due. true: this caller must run it and then call
 * finishRun. false: not due (or another tick holds it).
 * @param {Function} sql
 * @param {string} job
 * @param {{ now?: Date, minIntervalMs?: number, retryAfterMs?: number }} [opts]
 */
async function claimRun(sql, job, opts = {}) {
  await assertSchema(1);
  const now = opts.now ? new Date(opts.now) : new Date();
  const okCutoff = new Date(now.getTime() - (opts.minIntervalMs ?? DAY_MS)).toISOString();
  const retryCutoff = new Date(now.getTime() - (opts.retryAfterMs ?? HOUR_MS)).toISOString();
  const rows = await sql`INSERT INTO maintenance_runs (job, last_started_at, last_status)
    VALUES (${job}, ${now.toISOString()}::timestamptz, 'running')
    ON CONFLICT (job) DO UPDATE
      SET last_started_at = EXCLUDED.last_started_at, last_status = 'running'
      WHERE maintenance_runs.last_status = 'partial'
         OR (maintenance_runs.last_status = 'ok' AND maintenance_runs.last_started_at <= ${okCutoff}::timestamptz)
         OR (maintenance_runs.last_status IN ('error', 'running') AND maintenance_runs.last_started_at <= ${retryCutoff}::timestamptz)
    RETURNING job`;
  return Array.isArray(rows) && rows.length > 0;
}

/**
 * Record how a claimed run ended.
 * @param {Function} sql
 * @param {string} job
 * @param {{ status: 'ok'|'partial'|'error', detail?: unknown, now?: Date }} outcome
 */
async function finishRun(sql, job, outcome) {
  await assertSchema(1);
  const status = STATUSES.includes(outcome.status) && outcome.status !== 'running' ? outcome.status : 'error';
  const now = outcome.now ? new Date(outcome.now) : new Date();
  const detail = outcome.detail === undefined ? null : JSON.stringify(outcome.detail);
  await sql`UPDATE maintenance_runs
    SET last_finished_at = ${now.toISOString()}::timestamptz, last_status = ${status}, last_detail = ${detail}
    WHERE job = ${job}`;
}

module.exports = { ensureMaintenanceTable, claimRun, finishRun, DAY_MS, HOUR_MS };
