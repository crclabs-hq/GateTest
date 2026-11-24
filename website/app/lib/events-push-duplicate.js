'use strict';
// What a repeated POST /api/events/push event id is answered with (Merjax gluecron-com-50,
// 2026-11-19; contract docs/contracts/events-push-duplicate.v1.json). The host reads a verdict
// found in our HTTP answer with the same scope rules as a callback, so a repeat recovers a
// callback that was lost. The verdict is built by the callback's own builder from the stored row,
// never re-derived here (Doctrine 4). It is returned only to a request that names the stored
// row's repository; any other request, or any read failure, gets the plain duplicate answer.
const { buildGluecronPayload, eventIdArgOf } = require('./gluecron-callback');

// Queue status -> the state a duplicate answer reports. A queue 'failed' row is still retrying.
const STATE_OF_STATUS = Object.freeze({
  queued: 'queued',
  pending: 'queued',
  running: 'running',
  in_progress: 'running',
  failed: 'running',
  dead: 'failed',
  error: 'failed',
  not_checked: 'not_checked',
});

/**
 * The extra fields for a duplicate answer: {} (nothing known or not allowed), {state}, or
 * {state:'done', verdict}. Never throws.
 * @param {{ eventId:string, repository:string, sql:Function, queueStore:object }} a
 * @returns {Promise<{state?:string, verdict?:object}>}
 */
async function duplicateAnswer({ eventId, repository, sql, queueStore }) {
  try {
    if (!queueStore || typeof queueStore.getScanByEventId !== 'function') return {};
    const row = await queueStore.getScanByEventId(eventId, sql);
    // The event id alone is not proof of identity: another tenant's row is never described.
    if (!row || typeof row.repository !== 'string' || row.repository !== repository) return {};
    const status = String(row.status || '').toLowerCase();
    if (status === 'done') {
      if (!row.result_json || typeof row.result_json !== 'object') return {};
      const verdict = buildGluecronPayload({
        repository: row.repository, sha: row.sha, ref: row.ref || undefined,
        scanResult: row.result_json, ...eventIdArgOf(row),
      });
      return { state: 'done', verdict };
    }
    const state = STATE_OF_STATUS[status];
    return state ? { state } : {};
  } catch (err) { // error-ok: the duplicate answer must not depend on this read
    console.error('[events-push] duplicate answer read failed for event', eventId, err && err.name ? err.name : 'error');
    return {};
  }
}

module.exports = { duplicateAnswer, STATE_OF_STATUS };
