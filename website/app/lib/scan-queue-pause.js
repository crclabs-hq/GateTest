'use strict';

/**
 * Scan-queue kill switch (`scan_queue_paused`, KI 129 / GT-S.5 / ADR-015 §3.3).
 *
 * Single source of truth for pausing and resuming scan_queue claiming without
 * dropping jobs or faking an idle/pass state. State is stored in `medic_controls`
 * under key `scan_queue_paused` (settable via the audited `queue.pause` console
 * action) and can also be forced immediately via `GATETEST_SCAN_QUEUE_PAUSED`.
 */

const QUEUE_PAUSED_CONTROL_KEY = 'scan_queue_paused';
const DEFERRED_PAUSED = 'paused';
const QUEUE_PAUSED_REASON = 'not checked: paused';
const PAUSED_TRUTHY_VALUES = Object.freeze(['1', 'true', 'on', 'paused', 'yes']);

/** Normalize a control value into a boolean pause verdict. */
function isQueuePausedValue(value) {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined) return false;
  return PAUSED_TRUTHY_VALUES.includes(String(value).trim().toLowerCase());
}

/**
 * Emergency env-var kill switch. Unset or `'0'` leaves the queue running (the
 * database control still applies); `'1'`, `'true'`, `'on'`, `'paused'`, or `'yes'`
 * pauses claiming immediately without waiting on a database round trip.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
function isQueuePausedByEnv(env = process.env) {
  // opt-out-switch: emergency scan-queue kill switch (KI 129); queue runs unpaused by default
  const raw = env && env.GATETEST_SCAN_QUEUE_PAUSED;
  return isQueuePausedValue(raw);
}

/** Build the honest three-state claim outcome when the queue is paused. */
function buildPausedOutcome(concurrency) {
  return {
    job: null,
    deferred: DEFERRED_PAUSED,
    notChecked: true,
    reason: QUEUE_PAUSED_REASON,
    concurrency,
  };
}

/**
 * Read the current pause state (env override first, then `medic_controls`).
 * Three-state honesty: a missing or failing database connection returns
 * `{ checked: false, paused: null }` rather than pretending the queue is unpaused.
 *
 * @param {Function|null|undefined} sql
 * @param {Record<string, string | undefined>} [env]
 */
async function readScanQueuePauseState(sql, env = process.env) {
  if (isQueuePausedByEnv(env)) {
    return {
      checked: true,
      paused: true,
      source: 'env',
      value: String(env.GATETEST_SCAN_QUEUE_PAUSED).trim(),
      updatedAt: null,
      reason: QUEUE_PAUSED_REASON,
    };
  }
  if (typeof sql !== 'function') {
    return {
      checked: false,
      paused: null,
      source: 'unreadable',
      value: null,
      updatedAt: null,
      reason: 'not checked: no database connection',
    };
  }
  try {
    const rows = await sql`
      SELECT value, updated_at
      FROM medic_controls
      WHERE key = ${QUEUE_PAUSED_CONTROL_KEY}
      LIMIT 1
    `;
    const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    const value = row && row.value !== undefined && row.value !== null ? String(row.value) : null;
    const paused = isQueuePausedValue(value);
    const updatedAt = row && row.updated_at
      ? (row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at))
      : null;
    return {
      checked: true,
      paused,
      source: 'database',
      value,
      updatedAt,
      reason: paused ? QUEUE_PAUSED_REASON : null,
    };
  } catch (err) { // error-ok — fail-closed three-state read; never leak driver text into responses
    console.warn('[scan-queue-pause] failed to read scan_queue_paused control:', err && err.message ? err.message : err);
    return {
      checked: false,
      paused: null,
      source: 'unreadable',
      value: null,
      updatedAt: null,
      reason: 'not checked: pause control unreadable',
    };
  }
}

/**
 * Persist the `scan_queue_paused` flag in `medic_controls`.
 *
 * @param {Function} sql
 * @param {boolean} paused
 */
async function setScanQueuePaused(sql, paused) {
  if (typeof sql !== 'function') {
    throw new Error('setScanQueuePaused: sql tagged-template is required');
  }
  if (typeof paused !== 'boolean') {
    throw new TypeError('setScanQueuePaused: paused must be a boolean');
  }
  const value = paused ? 'on' : 'off';
  await sql`
    INSERT INTO medic_controls (key, value, updated_at)
    VALUES (${QUEUE_PAUSED_CONTROL_KEY}, ${value}, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
  `;
  return {
    ok: true,
    key: QUEUE_PAUSED_CONTROL_KEY,
    paused,
    value,
    reason: paused ? QUEUE_PAUSED_REASON : null,
  };
}

module.exports = {
  QUEUE_PAUSED_CONTROL_KEY,
  DEFERRED_PAUSED,
  QUEUE_PAUSED_REASON,
  PAUSED_TRUTHY_VALUES,
  isQueuePausedValue,
  isQueuePausedByEnv,
  buildPausedOutcome,
  readScanQueuePauseState,
  setScanQueuePaused,
};
