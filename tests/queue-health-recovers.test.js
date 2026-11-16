'use strict';

/**
 * AUDIT-4 (C): queue health must be able to recover.
 *
 * Production 2026-11-11: /api/health/deep read "queue: degraded, 58 scans could
 * not complete after retries" from an all-time GROUP BY status count. A dead
 * letter is never cleared, so the check could not turn ok even after the cause
 * was fixed. The verdict is now a window plus the order of events
 * (lib/queue-recency.js), read by the public status, the deep health and the
 * admin queue panel, and by getQueueStats from SQL that really asks the window.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { judgeRecentQueue } = require('../website/app/lib/queue-recency.js');
const { summarisePublicStatus } = require('../website/app/lib/public-status.js');
const { getQueueStats } = require('../website/app/lib/scan-queue-store.js');
const { buildOpsSnapshot } = require('../website/app/lib/admin-ops.js');

const T = (h) => new Date(Date.UTC(2026, 10, 12, 12, 0, 0) - h * 3600_000).toISOString();
const recent = (o) => ({ checked: true, window_hours: 24, dead: 0, done: 0, last_completed_at: null, last_dead_at: null, ...o });

describe('judgeRecentQueue: one verdict per state', () => {
  it('degraded: a dead letter in the window and no completed scan after it, says both times', () => {
    const j = judgeRecentQueue(recent({ dead: 58, last_dead_at: T(2), last_completed_at: null }));
    assert.equal(j.state, 'degraded');
    assert.match(j.detail, /58 scans could not complete after retries in the last 24 h/);
    assert.match(j.detail, /last completed scan at never; last dead letter at 2026-11-12T10:00:00\.000Z/);
  });
  it('degraded: the last completion is OLDER than the last dead letter', () => {
    assert.equal(judgeRecentQueue(recent({ dead: 1, done: 4, last_completed_at: T(5), last_dead_at: T(1) })).state, 'degraded');
  });
  it('ok: a scan completed after the last dead letter: it recovered (the old rows are not cleared)', () => {
    const j = judgeRecentQueue(recent({ dead: 58, done: 1, last_dead_at: T(5), last_completed_at: T(1) }));
    assert.equal(j.state, 'ok');
    assert.match(j.detail, /completing again/);
  });
  it('ok: completions in the window and no dead letter', () => {
    assert.equal(judgeRecentQueue(recent({ done: 3, last_completed_at: T(1) })).state, 'ok');
  });
  it('unknown, never ok: nothing finished in the window', () => {
    const j = judgeRecentQueue(recent({ last_completed_at: T(30), last_dead_at: T(40) }));
    assert.equal(j.state, 'unknown');
    assert.match(j.detail, /No scan finished in the last 24 hours: cannot tell/);
  });
  it('unknown: the recent read was not made or is malformed', () => {
    for (const bad of [undefined, null, { checked: false, reason: 'x' }, { checked: true, dead: 'a', done: 0 }, 'nope']) {
      assert.equal(judgeRecentQueue(bad).state, 'unknown', JSON.stringify(bad));
    }
  });
});

describe('the public status and the admin panel use it, not the all-time count', () => {
  const NOW = Date.parse(T(0));
  const status = (queue) => summarisePublicStatus({
    queue, worker: { lastActivityAt: T(1) }, build: { version: '1.0.0' }, now: NOW,
  }).components.find((c) => c.name === 'Hosted scans');
  const q = (r, dead = 58) => ({ queued: 0, running: 0, done: 0, dead, oldest_queued_age_s: null, recent: r });

  it('58 old dead letters and a completion since: operational (was degraded forever)', () => {
    assert.equal(status(q(recent({ dead: 58, done: 2, last_dead_at: T(6), last_completed_at: T(1) }))).state, 'operational');
  });
  it('control: the same all-time total with no completion since is still degraded', () => {
    assert.equal(status(q(recent({ dead: 58, last_dead_at: T(1) }))).state, 'degraded');
  });
  it('an empty window is unknown, not operational; a missing recent read is unknown too', () => {
    assert.equal(status(q(recent({}), 0)).state, 'unknown');
    assert.equal(status(q(undefined, 0)).state, 'unknown');
  });
  it('a stale queue is still degraded even when scans completed', () => {
    assert.equal(status({ queued: 3, running: 0, done: 0, dead: 0, oldest_queued_age_s: 99999, recent: recent({ done: 1, last_completed_at: T(1) }) }).state, 'degraded');
  });

  it('admin: all-time total stays a number, the verdict is the window', async () => {
    const mk = (r) => buildOpsSnapshot({
      getSql: () => async () => [], getQueueStats: async () => ({ queued: 0, running: 0, done: 5, dead: 58, oldest_queued_age_s: null, recent: r }),
      env: {}, now: () => new Date(NOW),
    });
    const healthy = await mk(recent({ dead: 58, done: 1, last_dead_at: T(6), last_completed_at: T(1) }));
    assert.equal(healthy.queue.dead, 58);
    assert.equal(healthy.queue.state, 'ok');
    const broken = await mk(recent({ dead: 58, last_dead_at: T(1) }));
    assert.equal(broken.queue.state, 'warn');
  });
});

describe('getQueueStats reads the window from SQL', () => {
  it('asks for the last 24 h and the last times, and returns them with the all-time counts', async () => {
    const texts = [];
    const sql = async (strings, ...values) => {
      const text = strings.join('?').replace(/\s+/g, ' ');
      texts.push({ text, values });
      if (/GROUP BY status/.test(text)) return [{ status: 'dead', n: 58, oldest_age_s: 9 }];
      if (/AS last_completed_at/.test(text)) return [{ dead: 0, done: 2, last_completed_at: new Date(T(1)), last_dead_at: T(9) }];
      return [];
    };
    const s = await getQueueStats(sql);
    assert.equal(s.dead, 58, 'the all-time total is still there');
    assert.deepEqual(s.recent, { checked: true, window_hours: 24, dead: 0, done: 2, last_completed_at: T(1), last_dead_at: T(9) });
    const q = texts.find((t) => /AS last_completed_at/.test(t.text));
    assert.match(q.text, /status = 'dead' AND completed_at >= NOW\(\)/);
    assert.deepEqual(q.values.filter((v) => typeof v === 'number'), [24, 24], 'the window is a parameter, not spliced text');
  });
  it('a failing recent read is "not checked", the counts survive', async () => {
    const sql = async (strings) => {
      const text = strings.join('?');
      if (/GROUP BY status/.test(text)) return [{ status: 'done', n: 1, oldest_age_s: 1 }];
      if (/AS last_completed_at/.test(text)) throw new Error('boom postgres://user:pw@host/db');
      return [];
    };
    const s = await getQueueStats(sql);
    assert.equal(s.done, 1);
    assert.equal(s.recent.checked, false);
    assert.doesNotMatch(s.recent.reason, /pw@host/);
    assert.equal(judgeRecentQueue(s.recent).state, 'unknown');
  });
});
