'use strict';

/**
 * ADR-010 stage 3 (GT-F.116): the request/response logic for the enqueue-and-poll
 * scan door, kept out of the route files so it is testable and so a route that
 * uses it holds no engine import at all.
 *
 *   POST  handleScanRequestPost -> 202 { state: 'queued', id, pollUrl } | 4xx/503
 *   GET   handleScanRequestGet  -> 200 { state: queued|running|completed|... }
 *
 * A route is a thin adapter: it reads the body, derives `requesterKey` from the
 * caller's IP (or session), calls one function here and returns the answer. The
 * Stripe webhook is not served by this door (enqueueRequestScan refuses it).
 */

const { enqueueRequestScan, readRequestScan } = require('./scan-enqueue-poll');

const NO_STORE = Object.freeze({ 'Cache-Control': 'no-store' });
const POLL_PATH = '/api/scan/request';

function reply(status, body, extra = {}) {
  return { status, body, headers: { ...NO_STORE, ...extra } };
}

function retryHeader(seconds) {
  return Number.isFinite(seconds) ? { 'Retry-After': String(seconds) } : {};
}

const REFUSAL_STATUS = Object.freeze({
  'requester-required': 400,
  'invalid-repository': 400,
  'invalid-tier': 400,
  'unknown-kind': 400,
  'stripe-webhook-path-not-moved': 400,
  'too-many-in-flight': 429,
  'no-database': 503,
  'not-enqueued': 503,
});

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
