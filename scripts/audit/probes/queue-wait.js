'use strict';

/**
 * queue-wait: how long a scan waits before a worker starts it (scan_queue,
 * SELECT only). Two measures: the p90 of started_at - created_at over the last
 * hour (P1 above 300 s, at least 5 started scans), and the age of the oldest
 * runnable queued row (P0 above 900 s: the drain is stuck, not slow).
 */

const { ok, breach, notChecked } = require('../lib');

const ID = 'queue-wait';
const P90_SECONDS = 300;
const OLDEST_SECONDS = 900;
const MIN_SAMPLES = 5;

const P90_SQL = `
  SELECT COUNT(*)::int AS n,
         percentile_cont(0.9) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (started_at - created_at))) AS p90
  FROM scan_queue
  WHERE started_at IS NOT NULL AND started_at > NOW() - make_interval(hours => $1::int)`;

const OLDEST_SQL = `
  SELECT COUNT(*)::int AS n,
         COALESCE(MAX(EXTRACT(EPOCH FROM (NOW() - next_run_at))), 0) AS oldest
  FROM scan_queue
  WHERE status = 'queued' AND next_run_at <= NOW()`;

async function run(ctx) {
  let p;
  let o;
  try {
    p = (await ctx.sql(P90_SQL, [1]))[0];
    o = (await ctx.sql(OLDEST_SQL, []))[0];
  } catch (err) {
    return notChecked(ID, `scan_queue unreadable: ${err.message}`.slice(0, 200));
  }
  if (!p || !o) return notChecked(ID, 'scan_queue answered no row');
  const n = Number(p.n) || 0;
  const p90 = p.p90 === null || p.p90 === undefined ? null : Number(p.p90);
  const oldest = Number(o.oldest) || 0;
  const breaches = [];
  if (n >= MIN_SAMPLES && p90 !== null && p90 > P90_SECONDS) {
    breaches.push({ key: 'p90', severity: 'P1', summary: `queue wait p90 is ${Math.round(p90)} s over ${n} scans in the last hour`, evidence: { p90Seconds: Math.round(p90), samples: n } });
  }
  if (oldest > OLDEST_SECONDS) {
    breaches.push({ key: 'oldest-queued', severity: 'P0', summary: `oldest runnable queued scan has waited ${Math.round(oldest)} s (${Number(o.n) || 0} runnable)`, evidence: { oldestSeconds: Math.round(oldest), runnable: Number(o.n) || 0 } });
  }
  const threshold = { p90Seconds: P90_SECONDS, oldestSeconds: OLDEST_SECONDS, minSamples: MIN_SAMPLES };
  const value = { p90Seconds: p90 === null ? null : Math.round(p90), samples: n, oldestSeconds: Math.round(oldest) };
  return breaches.length ? breach(ID, breaches, { value, threshold }) : ok(ID, { value, threshold });
}

module.exports = { id: ID, area: 'scans', run, P90_SECONDS, OLDEST_SECONDS, MIN_SAMPLES };
