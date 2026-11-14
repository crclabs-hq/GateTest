'use strict';

/**
 * Is the hosted-scan queue healthy NOW? The ONE definition (Doctrine #4) read
 * by the public status page, /api/health/deep and the admin queue panel.
 *
 * Until AUDIT-4 these read an all-time `GROUP BY status` count: a dead letter is
 * never cleared, so "58 scans could not complete after retries" stayed degraded
 * forever, even after the cause was fixed (health that cannot recover is not
 * health). The verdict now reads a window and the order of events:
 *
 *   degraded  a dead letter inside the window and no completed scan after it
 *   ok        the most recent terminal job inside the window completed
 *   unknown   nothing ran inside the window: "cannot tell", never ok
 *   unknown   the recent read itself was not made or came back malformed
 *
 * Pure: no I/O. Reasons are fixed templates carrying counts and times only.
 */

const QUEUE_HEALTH_WINDOW_HOURS = 24;

function toMs(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

function isCount(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/**
 * @param {unknown} recent  getQueueStats(...).recent:
 *   { checked:true, window_hours, dead, done, last_completed_at, last_dead_at } | { checked:false, reason }
 * @returns {{ state: 'ok' | 'degraded' | 'unknown', detail: string, lastCompletedAt: string|null, lastDeadAt: string|null }}
 */
function judgeRecentQueue(recent) {
  const none = { lastCompletedAt: null, lastDeadAt: null };
  if (!recent || typeof recent !== 'object' || recent.checked !== true || !isCount(recent.dead) || !isCount(recent.done)) {
    return { state: 'unknown', detail: 'Recent scan history could not be read: cannot tell.', ...none };
  }
  const hours = isCount(recent.window_hours) && recent.window_hours > 0 ? recent.window_hours : QUEUE_HEALTH_WINDOW_HOURS;
  const lastDone = toMs(recent.last_completed_at);
  const lastDead = toMs(recent.last_dead_at);
  const times = { lastCompletedAt: lastDone === null ? null : iso(lastDone), lastDeadAt: lastDead === null ? null : iso(lastDead) };
  const stamps = [
    `last completed scan at ${times.lastCompletedAt || 'never'}`,
    `last dead letter at ${times.lastDeadAt || 'never'}`,
  ].join('; ');

  if (recent.dead > 0) {
    const recovered = lastDone !== null && (lastDead === null || lastDone > lastDead);
    if (!recovered) {
      return {
        state: 'degraded',
        detail: `${recent.dead} scan${recent.dead === 1 ? '' : 's'} could not complete after retries in the last ${hours} h and none has completed since; ${stamps}.`,
        ...times,
      };
    }
    return { state: 'ok', detail: `Scans are completing again after ${recent.dead} dead letter${recent.dead === 1 ? '' : 's'} in the last ${hours} h; ${stamps}.`, ...times };
  }
  if (recent.done > 0) {
    return { state: 'ok', detail: `${recent.done} scan${recent.done === 1 ? '' : 's'} completed in the last ${hours} h, none dead-lettered; ${stamps}.`, ...times };
  }
  return { state: 'unknown', detail: `No scan finished in the last ${hours} hours: cannot tell; ${stamps}.`, ...times };
}

module.exports = { QUEUE_HEALTH_WINDOW_HOURS, judgeRecentQueue };
