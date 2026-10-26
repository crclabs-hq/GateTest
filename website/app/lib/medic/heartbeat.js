/**
 * The heartbeat answer an OUTSIDE monitor reads (KI #119 phase 2, rung d).
 *
 * When the box cron dies, nothing inside the box can page — the medic's own
 * `medic:heartbeat` case only runs inside a sweep, so a dead tick silences
 * the very alarm that should report it. The fix is this one exported fact,
 * served publicly at /api/medic/heartbeat and polled from OUTSIDE the box
 * (.gluecron/workflows/estate-probe.yml, Medic step): the age of the last sweep,
 * three-state, nothing else. It deliberately discloses no board detail —
 * sweep age is the same sensitivity class as /api/platform-status.
 *
 * One definition: the staleness threshold is HEARTBEAT_STALE_MINUTES from
 * lib/medic/cases.js — the inside case and the outside monitor must never
 * disagree about what "stale" means.
 */

'use strict';

const { HEARTBEAT_STALE_MINUTES } = require('./cases');

/**
 * Three-state answer from the last sweep time.
 *   fresh       — a sweep ran within the staleness window
 *   stale       — the last sweep is older than the window (the alarm)
 *   not_checked — no sweep has EVER been recorded: distinct from stale,
 *                 because "the medic never started" and "the medic stopped"
 *                 have different owners (wiring vs the box tick).
 *
 * @param {{ lastRunAt: Date|null, now?: Date, staleAfterMinutes?: number }} args
 */
function heartbeatAnswer({ lastRunAt, now = new Date(), staleAfterMinutes = HEARTBEAT_STALE_MINUTES }) {
  if (!lastRunAt) {
    return {
      status: 'not_checked',
      reason: 'no medic sweep has ever been recorded',
      ageMinutes: null,
      staleAfterMinutes,
    };
  }
  const ageMinutes = Math.round((now.getTime() - lastRunAt.getTime()) / 60000);
  if (ageMinutes > staleAfterMinutes) {
    return { status: 'stale', ageMinutes, staleAfterMinutes };
  }
  return { status: 'fresh', ageMinutes, staleAfterMinutes };
}

module.exports = { heartbeatAnswer, HEARTBEAT_STALE_MINUTES };
