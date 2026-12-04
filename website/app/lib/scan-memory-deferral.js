'use strict';

/**
 * Hosted memory-budget deferral (KI 245 / GT-F.302).
 *
 * When the live memory plan cannot give an engine child its minimum heap
 * (`engine:memory-budget`), the scan did not run. Putting the row back on the
 * queue must give back the attempt `claimNextJob` incremented (`attempts - 1`),
 * release its capacity slot in the same statement, and back off briefly so a
 * loaded box does not exhaust MAX_ATTEMPTS without ever running the scan.
 */

const { MEMORY_BUDGET_NOT_CHECKED, isMemoryDeferralResult } = require('./scan-memory-budget');

const MEMORY_DEFER_TICK_REASON = 'memory-budget';
const DEFAULT_DEFER_BACKOFF_SECONDS = 30;

/**
 * Requeue a running scan without spending an attempt and release its slot.
 * Mirrors `releaseForShutdown` for claim-token safety and slot matching
 * (`attempts + 1 AS claimed_attempts`), while setting `next_run_at` to a short
 * backoff so a loaded host is not immediately re-hit in a tight loop.
 *
 * @param {{ id: number, error: unknown, sql: Function, claimed: number|null, backoffSec?: number }} args
 * @returns {Promise<Array<{id: number}>>}
 */
async function deferForMemorySql({ id, error, sql, claimed, backoffSec = DEFAULT_DEFER_BACKOFF_SECONDS }) {
  if (!sql || typeof sql !== 'function') throw new Error('deferForMemory: sql tagged-template is required');
  if (id === null || id === undefined) throw new Error('deferForMemory: id is required');
  const errText = String(error && error.message ? error.message : error || MEMORY_BUDGET_NOT_CHECKED).slice(0, 1000);
  const waitSec = Number.isFinite(Number(backoffSec)) && Number(backoffSec) >= 0
    ? Math.floor(Number(backoffSec))
    : DEFAULT_DEFER_BACKOFF_SECONDS;
  return sql`
    WITH moved AS (
      UPDATE scan_queue
      SET status = 'queued',
          attempts = GREATEST(attempts - 1, 0),
          last_error = ${errText},
          next_run_at = NOW() + (${waitSec} || ' seconds')::interval
      WHERE (${claimed}::int IS NULL OR attempts = ${claimed}::int)
        AND status = 'running'
        AND id = ${id}
      RETURNING id, attempts + 1 AS claimed_attempts
    ), released AS (
      UPDATE scan_slots s
      SET job_id = NULL, attempts = NULL, claimed_at = NULL
      FROM moved
      WHERE s.job_id = moved.id AND s.attempts = moved.claimed_attempts
    )
    SELECT id FROM moved
  `;
}

/**
 * Handle an `engine:memory-budget` scan result in the worker tick.
 * Returns the tick result when the scan was deferred for memory, or `null`
 * so ordinary failures continue through `markFailed` and spend an attempt.
 *
 * @param {{
 *   job: { id: number, attempts?: number },
 *   scanResult: unknown,
 *   sql: Function,
 *   queueStore: Record<string, Function>,
 *   reclaimed: number,
 *   withStopDetail: Function,
 *   claimOf: Function,
 *   isStale: Function,
 *   staleTickResult: Function,
 *   logTag?: string,
 * }} args
 * @returns {Promise<Record<string, unknown>|null>}
 */
async function handleMemoryDeferral({
  job, scanResult, sql, queueStore, reclaimed, withStopDetail, claimOf, isStale, staleTickResult, logTag = 'repo',
}) {
  if (!isMemoryDeferralResult(scanResult)) return null;
  const rawErrMsg = (scanResult && scanResult.error) || MEMORY_BUDGET_NOT_CHECKED;
  const errMsg = withStopDetail(rawErrMsg, scanResult);
  const claim = claimOf(job);
  try {
    const outcome = typeof queueStore.deferForMemory === 'function'
      ? await queueStore.deferForMemory(job.id, errMsg, sql, { claim })
      : await queueStore.markFailed(job.id, errMsg, true, sql, { claim, deferForMemory: true });
    if (isStale(outcome)) return staleTickResult(job, reclaimed);
  } catch (err) { // error-ok — the deferral outcome is returned regardless; a lost write is logged and reclaimed
    console.error(`[scan-worker] deferForMemory (${logTag}) failed:`, err && err.message ? err.message : err);
  }
  return {
    ok: true,
    jobId: job.id,
    deferred: MEMORY_DEFER_TICK_REASON,
    attempts: Math.max(0, (Number(job.attempts) || 1) - 1),
    willRetry: true,
    terminal: false,
    reclaimed,
    error: String(errMsg).slice(0, 500),
  };
}

module.exports = {
  MEMORY_DEFER_TICK_REASON,
  DEFAULT_DEFER_BACKOFF_SECONDS,
  deferForMemorySql,
  handleMemoryDeferral,
};
