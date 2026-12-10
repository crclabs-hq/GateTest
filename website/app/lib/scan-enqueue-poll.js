'use strict';

/**
 * ADR-010 stage 3 (GT-F.116): an in-request scan path becomes enqueue-then-poll.
 *
 * A route that today runs the engine inside the request (playground, preview,
 * /api/scan/run, /api/v1/scan) calls `enqueueRequestScan` instead: one
 * `scan_queue` row on the `api` host, answered at once with an opaque event id.
 * The caller then polls `readRequestScan`. This module never imports the engine,
 * the executor or any scan code (a test pins that), so a request handler that
 * uses it cannot scan in-request.
 *
 * The Stripe webhook is deliberately NOT a kind here: it keeps its own path
 * (billing cutover is Boss Rule 1) and `enqueueRequestScan` refuses it by name.
 *
 * States, never a silent empty (Doctrine #1):
 *   queued | running | completed | not_checked | failed | not_found | refused
 * A result is returned only once the row is terminal.
 */

const crypto = require('node:crypto');

/** The request-scan kinds that may use enqueue-and-poll. One home. */
const REQUEST_SCAN_KINDS = Object.freeze(['playground', 'preview', 'scan-run', 'api-v1']);
const EVENT_PREFIX = 'req';
const POLL_RETRY_SECONDS = 2;
const REPOSITORY_MAX = 300;
const TIERS = Object.freeze(['quick', 'full', 'scan_fix', 'forensic', 'free']);

function defaultStore() {
  // Lazy: the store pulls the schema checker; tests inject their own.
  return require('./scan-queue-store');
}

function requesterTag(requesterKey) {
  if (typeof requesterKey !== 'string' || !requesterKey) return 'anon';
  return crypto.createHash('sha256').update(requesterKey).digest('hex').slice(0, 16);
}

function newEventId(kind, randomBytes = crypto.randomBytes) {
  return `${EVENT_PREFIX}:${kind}:${randomBytes(16).toString('hex')}`;
}

function isRequestEventId(eventId) {
  if (typeof eventId !== 'string') return false;
  const m = /^req:([a-z-]+):[0-9a-f]{32}$/.exec(eventId);
  return Boolean(m) && REQUEST_SCAN_KINDS.includes(m[1]);
}

function refusal(reason) {
  return { state: 'refused', enqueued: false, reason };
}

/**
 * @param {{kind:string, repository:string, sha?:string, tier?:string, requesterKey?:string,
 *   sql:Function, store?:object, randomBytes?:Function}} args
 */
async function enqueueRequestScan(args) {
  const { kind, repository, sha, tier = 'quick', requesterKey, sql, store = defaultStore(), randomBytes } = args || {};
  if (kind === 'stripe-webhook' || kind === 'stripe') return refusal('stripe-webhook-path-not-moved');
  if (!REQUEST_SCAN_KINDS.includes(kind)) return refusal('unknown-kind');
  if (typeof repository !== 'string' || !repository.trim() || repository.length > REPOSITORY_MAX) return refusal('invalid-repository');
  if (!TIERS.includes(tier)) return refusal('invalid-tier');
  if (typeof sql !== 'function') return refusal('no-database');

  const eventId = newEventId(kind, randomBytes);
  const out = await store.enqueueScan({
    eventId,
    repository: repository.trim(),
    sha: typeof sha === 'string' && sha ? sha : 'HEAD',
    host: 'api',
    triggeredBy: `req:${requesterTag(requesterKey)}`,
    metadata: { requestKind: kind, tier },
    sql,
  });
  if (out && out.notChecked) return { state: 'not_checked', enqueued: false, reason: 'quota' };
  if (!out || out.duplicate || out.id === null || out.id === undefined) return refusal('not-enqueued');
  return { state: 'queued', enqueued: true, eventId, retryAfterSeconds: POLL_RETRY_SECONDS };
}

/**
 * Poll one request scan. An id that is not ours, unknown, or owned by a different
 * requester all read `not_found`: no existence oracle.
 */
async function readRequestScan({ eventId, requesterKey, sql, store = defaultStore() } = {}) {
  if (!isRequestEventId(eventId) || typeof sql !== 'function') return { state: 'not_found' };
  const row = await store.getScanByEventId(eventId, sql);
  if (!row || row.host !== 'api') return { state: 'not_found' };
  if (row.triggered_by !== `req:${requesterTag(requesterKey)}`) return { state: 'not_found' };

  const state = store.publicStatusFor(row.status);
  if (state === 'queued' || state === 'running') return { state, eventId, retryAfterSeconds: POLL_RETRY_SECONDS };
  if (state === 'completed' || state === 'not_checked') {
    if (!row.result_json) return { state: 'not_checked', eventId, reason: 'result-missing' };
    return { state, eventId, result: row.result_json };
  }
  // failed: a generic reason; the internal last_error stays server-side.
  return { state: 'failed', eventId, reason: 'scan-failed' };
}

module.exports = { REQUEST_SCAN_KINDS, POLL_RETRY_SECONDS, enqueueRequestScan, readRequestScan, isRequestEventId };
