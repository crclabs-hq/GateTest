'use strict';
/**
 * Queue wait stats (website/app/lib/queue-wait-stats.js): the box-resize trigger.
 * Control pair on every threshold boundary; failure and thin data are never green.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { QUEUE_WAIT_THRESHOLDS: T, judgeQueueWait, readQueueWait } = require('../website/app/lib/queue-wait-stats');
const { buildOpsSnapshot } = require('../website/app/lib/admin-ops');

const NOW = new Date('2026-11-22T12:00:00Z');
const row = (o = {}) => ({ all7: 77, retried7: 7, n7: 70, n24: 10, p50_7d: 5, p95_7d: 30, p50_24h: 4, p95_24h: 20, days_over: 0, queued_now: 0, oldest_waiting_s: null, finished_with_coverage: 0, capped: 0, ...o });
const sqlOf = (rows) => { const calls = []; const f = async (s, ...v) => { calls.push({ text: s.join('?'), v }); return rows; }; f.calls = calls; return f; };

describe('judgeQueueWait thresholds', () => {
  const j = (p95, daysOver = 0, n7 = 50) => judgeQueueWait({ n7, p95_7d: p95, daysOver });
  it('just under 2 min is quiet, exactly 2 min is noticeable', () => {
    assert.equal(j(T.QUIET_BELOW_S - 1).verdict, 'quiet');
    assert.equal(j(T.QUIET_BELOW_S - 1).state, 'ok');
    assert.equal(j(T.QUIET_BELOW_S).verdict, 'noticeable');
  });
  it('a bad day (p95 over 10 min) is noticeable on 1 or 2 days, resize on 3, even with a low overall p95', () => {
    assert.equal(j(30, 0).verdict, 'quiet');
    assert.equal(j(30, 1).verdict, 'noticeable');
    assert.equal(j(30, T.BAD_DAYS_TO_RESIZE - 1).verdict, 'noticeable');
    const r = j(30, T.BAD_DAYS_TO_RESIZE);
    assert.equal(r.verdict, 'resize');
    assert.equal(r.headline, 'Customers are waiting: resize the box');
  });
  it('19 jobs is not checked, 20 is a verdict', () => {
    const a = j(1, 0, T.MIN_JOBS - 1);
    assert.equal(a.state, 'not_checked');
    assert.match(a.reason, /19 first-attempt scans/);
    assert.equal(j(1, 0, T.MIN_JOBS).state, 'ok');
  });
  it('a missing p95 is not checked, never green', () => {
    assert.equal(judgeQueueWait({ n7: 50, p95_7d: null, daysOver: 0 }).state, 'not_checked');
  });
});

describe('readQueueWait', () => {
  it('maps percentiles, rate, queue-now and passes only bound parameters', async () => {
    const sql = sqlOf([row({ n7: 70, queued_now: 3, oldest_waiting_s: '95.4', p95_7d: '30' })]);
    const r = await readQueueWait(sql, NOW);
    assert.equal(r.state, 'ok');
        assert.equal(r.queuedNow, 3);
    assert.equal(r.longestWaitingSec, 95.4);
    assert.deepEqual(r.waitSec, { p50_24h: 4, p95_24h: 20, p50_7d: 5, p95_7d: 30 });
    assert.equal(sql.calls.length, 1, 'one query');
    assert.ok(sql.calls[0].v.some((v) => v instanceof Date));
    assert.doesNotMatch(sql.calls[0].text, /repository/);
    assert.equal(r.jobsPerDay7d, 11, 'all rows created in 7 days / 7');
    assert.equal(r.retriedExcluded7d, 7);
  });
  it('pins the measure: UTC day buckets, first attempt only, ready-to-run queue, one scan of the window', async () => {
    const sql = sqlOf([row()]);
    await readQueueWait(sql, NOW);
    const t = sql.calls[0].text;
    assert.match(t, /DATE_TRUNC\('day', created_at AT TIME ZONE 'UTC'\)/);
    assert.match(t, /attempts = 1/);
    assert.match(t, /d\.p > \?/, 'strictly over: a day at exactly 600 s is not slow, 601 is');
    assert.match(t, /HAVING COUNT\(\*\) >= \?/, 'a quiet day does not count');
    assert.ok(sql.calls[0].v.includes(T.NOTICEABLE_UP_TO_S) && sql.calls[0].v.includes(T.MIN_DAY_JOBS), 'both bound from the one constant');
    assert.equal(T.MIN_DAY_JOBS, 5);
    assert.match(t, /next_run_at <= \?/);
    assert.equal((t.match(/FROM scan_queue/g) || []).length, 4, 'one windowed pass plus the three queued-now reads');
  });
  it('empty window: not checked, zero rate, no invented percentiles', async () => {
    const r = await readQueueWait(sqlOf([row({ n7: 0, n24: 0, p50_7d: null, p95_7d: null, p50_24h: null, p95_24h: null })]), NOW);
    assert.equal(r.state, 'not_checked');
    assert.equal(r.waitSec.p95_7d, null);
    assert.equal(r.longestWaitingSec, null);
  });
  it('a failing query is not_checked with the reason', async () => {
    const r = await readQueueWait(async () => { throw new Error('connection refused'); }, NOW);
    assert.equal(r.state, 'not_checked');
    assert.match(r.reason, /connection refused/);
  });
  it('capped share: measured when recorded, not checked when no scan recorded it', async () => {
    const a = await readQueueWait(sqlOf([row({ finished_with_coverage: 40, capped: 6 })]), NOW);
    assert.deepEqual(a.capped, { checked: true, share: 15, capped: 6, of: 40 });
    const b = await readQueueWait(sqlOf([row({ finished_with_coverage: 0, capped: 0 })]), NOW);
    assert.equal(b.capped.checked, false);
    assert.match(b.capped.reason, /not checked/);
  });
  it('no sql: not checked', async () => {
    assert.equal((await readQueueWait(null, NOW)).state, 'not_checked');
  });
});

describe('admin ops snapshot carries queueWait without moving overall', () => {
  it('queueWait not_checked leaves overall alone', async () => {
    const s = await buildOpsSnapshot({
      now: () => NOW,
      getSql: () => async () => [],
      getQueueStats: async () => ({ queued: 0, running: 0, done: 0, dead: 0, oldest_queued_age_s: null, recent: { checked: true, window_hours: 24, dead: 0, done: 1, last_completed_at: NOW.toISOString(), last_dead_at: null } }),
      getLaunchMetrics: async () => ({ pipeline: {}, latency: { completed: 1, queue_wait_s: { avg: 1, p95: 1 }, push_to_result_s: { avg: 1, p95: 1 } } }),
      readLastPullDeploy: () => ({ at: NOW.toISOString(), result: 'up-to-date', reason: '', from: 'a', to: 'a', consecutiveFailures: 0, firstFailedAt: null }),
      checkServerSpend: async () => ({ allowed: true, spentMicros: 0, ceilingMicros: 1e7, reason: 'ok' }),
      summarizeUsage: async () => ({ totals: {}, series: [] }),
      serverAccountKey: 'k',
      readQueueWait: async () => ({ state: 'not_checked', reason: 'thin' }),
    });
    assert.equal(s.queueWait.state, 'not_checked');
    assert.notEqual(s.overall, 'fail');
    const t = await buildOpsSnapshot({ ...{ now: () => NOW, getSql: () => async () => [] }, readQueueWait: async () => { throw new Error('boom'); } });
    assert.equal(t.queueWait.state, 'not_checked');
    assert.match(t.queueWait.reason, /boom/);
  });
});
