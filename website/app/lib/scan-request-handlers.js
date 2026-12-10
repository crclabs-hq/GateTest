'use strict';

/** ADR-010 stage 3 (GT-F.116): request/response logic of the enqueue-and-poll door; routes stay thin and import no engine. */

const { enqueueRequestScan, readRequestScan } = require('./scan-enqueue-poll');

const NO_STORE = Object.freeze({ 'Cache-Control': 'no-store' });
const POLL_PATH = '/api/scan/request';

const reply = (status, body, extra = {}) => ({ status, body, headers: { ...NO_STORE, ...extra } });
const retryHeader = (seconds) => (Number.isFinite(seconds) ? { 'Retry-After': String(seconds) } : {});

// Any refusal not listed here (requester-required, invalid-repository, invalid-tier, unknown-kind, stripe-webhook-path-not-moved) is a 400.
const REFUSAL_STATUS = Object.freeze({ 'too-many-in-flight': 429, 'no-database': 503, 'not-enqueued': 503 });

/** @param {{kind:string, body:object, requesterKey:string, sql:Function, store?:object}} a */
async function handleScanRequestPost({ kind, body, requesterKey, sql, store }) {
  const b = body && typeof body === 'object' ? body : {};
  const out = await enqueueRequestScan({ kind, repoUrl: b.repoUrl, tier: b.tier, requesterKey, sql, store });
  if (out.state === 'queued') {
    return reply(202, { ok: true, state: 'queued', id: out.eventId, pollUrl: `${POLL_PATH}/${out.eventId}` }, retryHeader(out.retryAfterSeconds));
  }
  if (out.state === 'not_checked') {
    return reply(503, { ok: false, state: 'not_checked', code: out.reason }, retryHeader(30));
  }
  return reply(REFUSAL_STATUS[out.reason] || 400, { ok: false, state: 'refused', code: out.reason }, retryHeader(out.retryAfterSeconds));
}

/** @param {{eventId:string, requesterKey:string, sql:Function, store?:object}} a */
async function handleScanRequestGet({ eventId, requesterKey, sql, store }) {
  const out = await readRequestScan({ eventId, requesterKey, sql, store });
  if (out.state === 'not_found') return reply(404, { ok: false, state: 'not_found' });
  return reply(200, { ok: true, ...out }, out.state === 'queued' || out.state === 'running' ? retryHeader(out.retryAfterSeconds) : {});
}

module.exports = { handleScanRequestPost, handleScanRequestGet, POLL_PATH };
