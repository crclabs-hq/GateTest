'use strict';

/**
 * Bounded, fail-closed transactional hot-row archiver for `scan_queue` (GT-F.121).
 *
 * Moves finished rows (`done`, `dead`, `not_checked`) older than the 8-day
 * Merjax supersede lookback floor (`MIN_ARCHIVE_AGE_HOURS = 192`, matching
 * GT-4.1 `SCAN_QUEUE_MIN_DAYS = 8`) from `public.scan_queue` into
 * `public.scan_queue_archive` using a single atomic `DELETE ... RETURNING` ->
 * `INSERT ... ON CONFLICT (id) DO NOTHING` CTE with `FOR UPDATE SKIP LOCKED`.
 *
 * Three-state honesty:
 * - `PASSED`: atomic batch completed cleanly (reports `moved` and `hasMore`).
 * - `BLOCKED`: caller options violate safety bounds (below 192h floor or batch cap).
 * - `NOT CHECKED`: missing DB client, unreadable query result, or DB failure.
 */

const MIN_ARCHIVE_AGE_HOURS = 192; // 8 days (GT-4.1 SCAN_QUEUE_MIN_DAYS = 8)
const MAX_ARCHIVE_AGE_HOURS = 36500 * 24; // 100 years; prevents PG int4 overflow
const DEFAULT_ARCHIVE_BATCH_LIMIT = 500;
const MAX_ARCHIVE_BATCH_LIMIT = 5000;
const ARCHIVE_ELIGIBLE_STATUSES = Object.freeze(['done', 'dead', 'not_checked']);

function blockedResult(reason) {
  return { status: 'BLOCKED', moved: 0, inserted: 0, hasMore: false, reason };
}

function notCheckedResult(reason) {
  return { status: 'NOT CHECKED', moved: 0, inserted: 0, hasMore: false, reason };
}

/**
 * Archive one bounded batch of finished `scan_queue` rows into `scan_queue_archive`.
 *
 * @param {Function|null|undefined} sql tagged-template SQL function
 * @param {Object} [opts]
 * @param {number} [opts.olderThanHours=192] minimum 192 (8 days)
 * @param {number} [opts.batchLimit=500] integer in [1, 5000]
 */
async function archiveFinishedScanQueueRows(sql, opts = {}) {
  if (typeof sql !== 'function') {
    return notCheckedResult('not checked: no database connection');
  }
  if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
    return blockedResult('blocked: archive options must be a plain object');
  }

  const olderThanHours = opts.olderThanHours === undefined ? MIN_ARCHIVE_AGE_HOURS : opts.olderThanHours;
  const batchLimit = opts.batchLimit === undefined ? DEFAULT_ARCHIVE_BATCH_LIMIT : opts.batchLimit;

  if (
    typeof olderThanHours !== 'number'
    || !Number.isFinite(olderThanHours)
    || !Number.isInteger(olderThanHours)
    || olderThanHours < MIN_ARCHIVE_AGE_HOURS
    || olderThanHours > MAX_ARCHIVE_AGE_HOURS
  ) {
    return blockedResult(
      `blocked: olderThanHours must be an integer between ${MIN_ARCHIVE_AGE_HOURS} and ${MAX_ARCHIVE_AGE_HOURS}`,
    );
  }

  if (
    typeof batchLimit !== 'number'
    || !Number.isFinite(batchLimit)
    || !Number.isInteger(batchLimit)
    || batchLimit < 1
    || batchLimit > MAX_ARCHIVE_BATCH_LIMIT
  ) {
    return blockedResult(`blocked: batchLimit must be an integer between 1 and ${MAX_ARCHIVE_BATCH_LIMIT}`);
  }

  try {
    // `AS MATERIALIZED` is required under FORCE RLS: without it PostgreSQL can plan
    // `WHERE id IN (SELECT ... LIMIT n FOR UPDATE SKIP LOCKED)` as a Nested Loop Semi Join
    // that re-executes the inner Limit/LockRows per outer row and exceeds `batchLimit`.
    const rows = await sql`
      WITH candidates AS MATERIALIZED (
        SELECT id
        FROM public.scan_queue
        WHERE status IN ('done', 'dead', 'not_checked')
          AND completed_at IS NOT NULL
          AND completed_at < NOW() - make_interval(hours => ${olderThanHours}::int)
        ORDER BY completed_at ASC, id ASC
        LIMIT ${batchLimit}::int
        FOR UPDATE SKIP LOCKED
      ),
      moved AS (
        DELETE FROM public.scan_queue AS q
        USING candidates AS c
        WHERE q.id = c.id
        RETURNING
          q.id, q.event_id, q.repository, q.sha, q.ref, q.pull_request_number, q.host, q.status,
          q.attempts, q.last_error, q.result_json, q.created_at, q.started_at, q.completed_at,
          q.next_run_at, q.triggered_by, q.metadata, q.base_sha, q.runtime_status,
          q.runtime_payload, q.runtime_completed_at, q.tenant_id, q.shard_key
      ),
      inserted AS (
        INSERT INTO public.scan_queue_archive (
          id, event_id, repository, sha, ref, pull_request_number, host, status,
          attempts, last_error, result_json, created_at, started_at, completed_at,
          next_run_at, triggered_by, metadata, base_sha, runtime_status,
          runtime_payload, runtime_completed_at, tenant_id, shard_key, archived_at
        )
        SELECT
          moved.id, moved.event_id, moved.repository, moved.sha, moved.ref,
          moved.pull_request_number, moved.host, moved.status, moved.attempts,
          moved.last_error, moved.result_json, moved.created_at, moved.started_at,
          moved.completed_at, moved.next_run_at, moved.triggered_by, moved.metadata,
          moved.base_sha, moved.runtime_status, moved.runtime_payload,
          moved.runtime_completed_at, moved.tenant_id, moved.shard_key, NOW()
        FROM moved
        ON CONFLICT (id) DO NOTHING
        RETURNING id
      )
      SELECT
        (SELECT COUNT(*)::int FROM moved) AS moved_count,
        (SELECT COUNT(*)::int FROM inserted) AS inserted_count
    `;

    const row = Array.isArray(rows) && rows.length === 1 && rows[0] && typeof rows[0] === 'object' ? rows[0] : null;
    const moved = row && row.moved_count !== null && row.moved_count !== undefined ? Number(row.moved_count) : NaN;
    const inserted = row && row.inserted_count !== null && row.inserted_count !== undefined ? Number(row.inserted_count) : NaN;
    if (!Number.isInteger(moved) || moved < 0 || !Number.isInteger(inserted) || inserted < 0) {
      return notCheckedResult('not checked: unreadable archival query result');
    }

    return {
      status: 'PASSED',
      moved,
      inserted,
      hasMore: moved === batchLimit,
      olderThanHours,
      batchLimit,
    };
  } catch (err) { // error-ok — never leak raw DB errors into caller responses
    console.warn('[scan-queue-archive] archival batch failed:', err && err.message ? err.message : err);
    return notCheckedResult('not checked: queue archival query failed');
  }
}

module.exports = {
  MIN_ARCHIVE_AGE_HOURS,
  MAX_ARCHIVE_AGE_HOURS,
  DEFAULT_ARCHIVE_BATCH_LIMIT,
  MAX_ARCHIVE_BATCH_LIMIT,
  ARCHIVE_ELIGIBLE_STATUSES,
  archiveFinishedScanQueueRows,
};
