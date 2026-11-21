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
 * "Capped" is `result_json.coverageTruncated` on a finished scan (scan-executor
 * sets it when the file read hit the file cap or the deadline). It cannot say
 * which of the two caps fired, so the figure is the share of finished scans
 * that were cut by either; scans whose result carries no such field are left
 * out of the denominator, and with none it reads "not checked".
 */

'use strict';

/** The ONE home of the resize trigger. Seconds unless the name says otherwise. */
const QUEUE_WAIT_THRESHOLDS = Object.freeze({
  /** p95 wait below this: nobody is waiting. */
  QUIET_BELOW_S: 120,
  /** p95 wait above this on BAD_DAYS_TO_RESIZE of the last 7 days: resize. */
  NOTICEABLE_UP_TO_S: 600,
  BAD_DAYS_TO_RESIZE: 3,
  /** Fewer jobs than this in the 7-day window and no verdict is given. */
  MIN_JOBS: 20,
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
    return notChecked(`only ${m && Number.isFinite(m.n7) ? m.n7 : 0} scans started in 7 days; ${T.MIN_JOBS} are needed before this says anything`);
  }
  if (m.p95_7d > T.NOTICEABLE_UP_TO_S && m.daysOver >= T.BAD_DAYS_TO_RESIZE) {
    return { state: 'fail', verdict: 'resize', headline: VERDICT_TEXT.resize, reason: `7-day p95 wait ${mins(m.p95_7d)}; over ${mins(T.NOTICEABLE_UP_TO_S)} on ${m.daysOver} of the last 7 days` };
  }
  if (m.p95_7d >= T.QUIET_BELOW_S) {
    return { state: 'warn', verdict: 'noticeable', headline: VERDICT_TEXT.noticeable, reason: `7-day p95 wait ${mins(m.p95_7d)}; over ${mins(T.NOTICEABLE_UP_TO_S)} on ${m.daysOver} of the last 7 days` };
  }
  return { state: 'ok', verdict: 'quiet', headline: VERDICT_TEXT.quiet, reason: `7-day p95 wait ${mins(m.p95_7d)}, under ${mins(T.QUIET_BELOW_S)}` };
}

const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * One query, every figure. Bound parameters only; no repository name is selected.
 * @param {Function} sql  tagged-template sql
 * @param {Date} now
 */
async function readQueueWait(sql, now = new Date()) {
  if (typeof sql !== 'function') return notChecked('database not available');
  const since24 = new Date(now.getTime() - DAY_MS);
  const since7 = new Date(now.getTime() - 7 * DAY_MS);
  const slow = QUEUE_WAIT_THRESHOLDS.NOTICEABLE_UP_TO_S;
  let r;
  try {
    const rows = await sql`
      WITH w AS (
        SELECT created_at, EXTRACT(EPOCH FROM (started_at - created_at)) AS wait_s
        FROM scan_queue
        WHERE started_at IS NOT NULL AND created_at >= ${since7}
      ), cut AS (
        SELECT (result_json->>'coverageTruncated') = 'true' AS capped
        FROM scan_queue
        WHERE status = 'done' AND created_at >= ${since7}
          AND result_json ? 'coverageTruncated'
      )
      SELECT
        (SELECT COUNT(*) FROM w)::int AS n7,
        (SELECT COUNT(*) FROM w WHERE created_at >= ${since24})::int AS n24,
        (SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY wait_s) FROM w) AS p50_7d,
        (SELECT PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY wait_s) FROM w) AS p95_7d,
        (SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY wait_s) FROM w WHERE created_at >= ${since24}) AS p50_24h,
        (SELECT PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY wait_s) FROM w WHERE created_at >= ${since24}) AS p95_24h,
        (SELECT COUNT(*) FROM (
           SELECT PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY wait_s) AS p
           FROM w GROUP BY DATE_TRUNC('day', created_at)) d WHERE d.p > ${slow})::int AS days_over,
        (SELECT COUNT(*) FROM scan_queue WHERE status = 'queued')::int AS queued_now,
        (SELECT EXTRACT(EPOCH FROM (${now}::timestamptz - MIN(created_at))) FROM scan_queue WHERE status = 'queued') AS oldest_waiting_s,
        (SELECT COUNT(*) FROM cut)::int AS finished_with_coverage,
        (SELECT COUNT(*) FROM cut WHERE capped)::int AS capped`;
    r = Array.isArray(rows) ? rows[0] : null;
  } catch (err) {
    return notChecked(`queue wait read failed: ${err && err.message ? err.message : err}`);
  }
  if (!r) return notChecked('queue wait read returned no row');
  const n7 = num(r.n7) ?? 0;
  const fin = num(r.finished_with_coverage) ?? 0;
  const figures = {
    jobs7d: n7,
    jobs24h: num(r.n24) ?? 0,
    jobsPerDay7d: Math.round((n7 / 7) * 10) / 10,
    waitSec: {
      p50_24h: num(r.p50_24h), p95_24h: num(r.p95_24h), p50_7d: num(r.p50_7d), p95_7d: num(r.p95_7d),
    },
    daysOver: num(r.days_over) ?? 0,
    queuedNow: num(r.queued_now) ?? 0,
    longestWaitingSec: num(r.oldest_waiting_s),
    capped: fin > 0
      ? { checked: true, share: Math.round((num(r.capped) / fin) * 1000) / 10, capped: num(r.capped) ?? 0, of: fin }
      : { checked: false, reason: 'not checked: no finished scan in 7 days recorded whether it was cut by the file or time cap' },
  };
  return { ...judgeQueueWait({ n7, p95_7d: figures.waitSec.p95_7d, daysOver: figures.daysOver }), ...figures };
}

module.exports = { QUEUE_WAIT_THRESHOLDS, VERDICT_TEXT, judgeQueueWait, readQueueWait };
