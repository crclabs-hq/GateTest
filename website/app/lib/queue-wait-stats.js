/**
 * Hosted-scan queue wait: the owner's trigger for resizing the app box.
 *
 * Owner, 2026-11-22: no bigger box until the numbers justify it. The agreed
 * trigger is how long customers wait for a scan to start and how often a scan
 * is cut short by the file cap or the time cap. This reads both from
 * `scan_queue` in ONE parameterised query and turns them into one plain
 * sentence. Three states (Doctrine #1): a verdict, or "not_checked" with the
 * reason: a failed read or too few jobs to say is never reported as green.
 *
 * The measure is first-attempt only; see QUEUE_WAIT_THRESHOLDS. "Capped" is `result_json.coverageTruncated` on a finished scan (scan-executor
 * sets it when the file read hit the file cap or the deadline). It cannot say
 * which of the two caps fired, so the figure is the share of finished scans
 * that were cut by either; scans whose result carries no such field are left
 * out of the denominator, and with none it reads "not checked".
 */

'use strict';

/**
 * The ONE home of the resize trigger. Seconds unless the name says otherwise.
 *
 * The measure: time from queued to started on the FIRST attempt (created_at to started_at of a row
 * with attempts = 1). A retried row (attempts > 1) is left out and counted, because its started_at
 * is the last attempt's and would include earlier run time and backoff.
 * The rule, exactly as coded (judgeQueueWait), over the last 7 days with at least MIN_JOBS first-attempt scans:
 *   resize      - the day's p95 wait was over NOTICEABLE_UP_TO_S (600 is not over, 601 is) on BAD_DAYS_TO_RESIZE or more UTC days;
 *                 a UTC day with fewer than MIN_DAY_JOBS first-attempt scans is not counted (one slow scan on a quiet day proves nothing)
 *   noticeable  - otherwise, the 7-day p95 is at least QUIET_BELOW_S, or any UTC day was over NOTICEABLE_UP_TO_S
 *   quiet       - otherwise
 *   not checked - fewer than MIN_JOBS, or the read failed
 */
const QUEUE_WAIT_THRESHOLDS = Object.freeze({
  QUIET_BELOW_S: 120,
  NOTICEABLE_UP_TO_S: 600,
  BAD_DAYS_TO_RESIZE: 3,
  MIN_JOBS: 20,
  MIN_DAY_JOBS: 5,
});

const DAY_MS = 24 * 60 * 60 * 1000;

const VERDICT_TEXT = Object.freeze({
  quiet: 'No one is waiting',
  noticeable: 'Waits are noticeable',
  resize: 'Customers are waiting: resize the box',
});

function notChecked(reason) {
  return { state: 'not_checked', verdict: null, headline: 'Not checked', reason };
}

function mins(s) {
  return s < 90 ? `${Math.round(s)}s` : `${Math.round(s / 60)} min`;
}

/**
 * Pure: the verdict from the measured figures.
 * @param {{n7:number, p95_7d:number|null, daysOver:number}} m
 */
function judgeQueueWait(m) {
  const T = QUEUE_WAIT_THRESHOLDS;
  if (!m || !Number.isFinite(m.n7) || m.n7 < T.MIN_JOBS || m.p95_7d == null || !Number.isFinite(m.p95_7d)) {
    return notChecked(`only ${m && Number.isFinite(m.n7) ? m.n7 : 0} first-attempt scans started in 7 days; ${T.MIN_JOBS} are needed before this says anything`);
  }
  const why = `7-day p95 wait ${mins(m.p95_7d)}; over ${mins(T.NOTICEABLE_UP_TO_S)} on ${m.daysOver} of the last 7 days`;
  if (m.daysOver >= T.BAD_DAYS_TO_RESIZE) return { state: 'fail', verdict: 'resize', headline: VERDICT_TEXT.resize, reason: why };
  if (m.p95_7d >= T.QUIET_BELOW_S || m.daysOver >= 1) return { state: 'warn', verdict: 'noticeable', headline: VERDICT_TEXT.noticeable, reason: why };
  return { state: 'ok', verdict: 'quiet', headline: VERDICT_TEXT.quiet, reason: `7-day p95 wait ${mins(m.p95_7d)}, under ${mins(T.QUIET_BELOW_S)}` };
}

const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** One pass over the last 7 days (`r`), every figure from it. Bound parameters only; no repository column is read. */
async function queryRows(sql, now) {
  const since24 = new Date(now.getTime() - DAY_MS);
  const since7 = new Date(now.getTime() - 7 * DAY_MS);
  const slow = QUEUE_WAIT_THRESHOLDS.NOTICEABLE_UP_TO_S;
  const minDay = QUEUE_WAIT_THRESHOLDS.MIN_DAY_JOBS;
  const rows = await sql`
    WITH r AS (
      SELECT created_at, started_at, attempts,
        EXTRACT(EPOCH FROM (started_at - created_at)) AS wait_s,
        CASE WHEN status = 'done' AND result_json ? 'coverageTruncated'
             THEN (result_json->>'coverageTruncated') = 'true' END AS capped
      FROM scan_queue WHERE created_at >= ${since7}
    ), w AS (
      SELECT created_at, wait_s FROM r WHERE started_at IS NOT NULL AND attempts = 1
    )
    SELECT
      (SELECT COUNT(*) FROM r)::int AS all7,
      (SELECT COUNT(*) FROM w)::int AS n7,
      (SELECT COUNT(*) FROM r WHERE started_at IS NOT NULL AND attempts > 1)::int AS retried7,
      (SELECT COUNT(*) FROM w WHERE created_at >= ${since24})::int AS n24,
      (SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY wait_s) FROM w) AS p50_7d,
      (SELECT PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY wait_s) FROM w) AS p95_7d,
      (SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY wait_s) FROM w WHERE created_at >= ${since24}) AS p50_24h,
      (SELECT PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY wait_s) FROM w WHERE created_at >= ${since24}) AS p95_24h,
      (SELECT COUNT(*) FROM (
         SELECT PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY wait_s) AS p
         FROM w GROUP BY DATE_TRUNC('day', created_at AT TIME ZONE 'UTC')
         HAVING COUNT(*) >= ${minDay}) d WHERE d.p > ${slow})::int AS days_over,
      (SELECT COUNT(*) FROM scan_queue WHERE status = 'queued' AND attempts = 0 AND next_run_at <= ${now}) AS queued_now,
      (SELECT COUNT(*) FROM scan_queue WHERE status = 'queued' AND (attempts > 0 OR next_run_at > ${now})) AS backoff_now,
      (SELECT EXTRACT(EPOCH FROM (${now}::timestamptz - MIN(created_at))) FROM scan_queue
         WHERE status = 'queued' AND attempts = 0 AND next_run_at <= ${now}) AS oldest_waiting_s,
      (SELECT COUNT(*) FROM r WHERE capped IS NOT NULL)::int AS finished_with_coverage,
      (SELECT COUNT(*) FROM r WHERE capped)::int AS capped`;
  return Array.isArray(rows) ? rows[0] : null;
}

function shape(r) {
  const n7 = num(r.n7) ?? 0;
  const fin = num(r.finished_with_coverage) ?? 0;
  const figures = {
    jobs7d: n7,
    jobsPerDay7d: Math.round(((num(r.all7) ?? 0) / 7) * 10) / 10,
    retriedExcluded7d: num(r.retried7) ?? 0,
    waitSec: { p50_24h: num(r.p50_24h), p95_24h: num(r.p95_24h), p50_7d: num(r.p50_7d), p95_7d: num(r.p95_7d) },
    daysOver: num(r.days_over) ?? 0,
    queuedNow: num(r.queued_now) ?? 0,
    backoffNow: num(r.backoff_now) ?? 0,
    longestWaitingSec: num(r.oldest_waiting_s),
    capped: fin > 0
      ? { checked: true, share: Math.round((num(r.capped) / fin) * 1000) / 10, capped: num(r.capped) ?? 0, of: fin }
      : { checked: false, reason: 'not checked: no finished scan in 7 days recorded whether it was cut by the file or time cap' },
  };
  return { ...judgeQueueWait({ n7, p95_7d: figures.waitSec.p95_7d, daysOver: figures.daysOver }), ...figures };
}

/** @param {Function} sql tagged-template sql  @param {Date} now */
async function readQueueWait(sql, now = new Date()) {
  if (typeof sql !== 'function') return notChecked('database not available');
  let r;
  try {
    r = await queryRows(sql, now);
  } catch (err) {
    return notChecked(`queue wait read failed: ${err && err.message ? err.message : err}`);
  }
  return r ? shape(r) : notChecked('queue wait read returned no row');
}

module.exports = { QUEUE_WAIT_THRESHOLDS, VERDICT_TEXT, judgeQueueWait, readQueueWait };
