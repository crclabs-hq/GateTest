'use strict';

/**
 * Reconnect delay for the control stream: exponential with a cap, plus a
 * bounded jitter so a fleet of tabs does not reconnect in lockstep after a
 * restart. `random` is injected so the schedule is deterministic in tests.
 */

const BASE_MS = 1000;
const CAP_MS = 30000;
const JITTER = 0.25;

/**
 * @param {number} attempt zero-based count of failed attempts so far
 * @param {() => number} [random] returns a number in [0, 1)
 * @returns {number} milliseconds to wait before the next attempt
 */
function backoffDelay(attempt, random = Math.random) {
  const n = Math.max(0, Math.floor(Number(attempt) || 0));
  const exp = Math.min(CAP_MS, BASE_MS * 2 ** Math.min(n, 16));
  const spread = exp * JITTER;
  return Math.round(Math.min(CAP_MS, exp - spread + random() * 2 * spread));
}

module.exports = { BASE_MS, CAP_MS, JITTER, backoffDelay };
