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
const { isDoorRepoUrl, isMerjaxRepoUrl } = require('./git-repo-url');

/** The request-scan kinds that may use enqueue-and-poll. One home. */
const REQUEST_SCAN_KINDS = Object.freeze(['playground', 'preview', 'scan-run', 'api-v1']);
/** The kinds an anonymous caller may enqueue (free suite). The keyed kinds keep their own doors. */
const FREE_SUITE_KINDS = Object.freeze(['playground', 'preview']);
const EVENT_PREFIX = 'req';
const POLL_RETRY_SECONDS = 2;
const REPOSITORY_MAX = 300;
const TIERS = Object.freeze(['quick', 'full', 'scan_fix', 'forensic', 'free']);
/** In-flight (queued, running or retrying) request scans one requester may hold at once. */
const MAX_INFLIGHT_PER_REQUESTER = 2;

function defaultStore() {
  // Lazy: the store pulls the schema checker; tests inject their own.
  return require('./scan-queue-store');
}

function requesterTag(requesterKey) {
  if (typeof requesterKey !== 'string' || !requesterKey) return null;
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

/** In-flight request rows held by one requester tag; null when the count cannot be read. */
async function inflightFor(tag, sql) {
  try {
    const rows = await sql`SELECT count(*)::int AS n FROM scan_queue
      WHERE host = 'api' AND triggered_by = ${`req:${tag}`} AND status IN ('queued', 'running', 'failed')`;
    // 'failed' is the legacy retrying status (PUBLIC_STATUS_MAP failed -> running); markFailed now requeues
    // or dead-letters, and a terminal failure is 'dead', which is not counted: a failed scan frees its slot.
    const n = Number(rows && rows[0] && rows[0].n);
    return Number.isFinite(n) ? n : null;
  } catch { // error-ok: an unreadable count is reported as not_checked by the caller, never admitted
    return null;
  }
}

/**
 * @param {{kind:string, repoUrl:string, sha?:string, tier?:string, requesterKey:string,
 *   sql:Function, store?:object, randomBytes?:Function}} args
 *   `repoUrl` must be a URL the api-host worker fetches (git-repo-url.js isDoorRepoUrl): it is stored as
 *   metadata.url, the field runApiHostJob reads. `requesterKey` is required: an absent key
 *   would put every anonymous caller under one shared tag.
 */
async function enqueueRequestScan(args) {
  const { kind, repoUrl, sha, tier = 'quick', requesterKey, sql, store = defaultStore(), randomBytes } = args || {};
  if (kind === 'stripe-webhook' || kind === 'stripe') return refusal('stripe-webhook-path-not-moved');
  if (!REQUEST_SCAN_KINDS.includes(kind)) return refusal('unknown-kind');
  if (typeof repoUrl !== 'string' || repoUrl.length > REPOSITORY_MAX || !isDoorRepoUrl(repoUrl.trim())) return refusal('invalid-repository');
  if (!TIERS.includes(tier)) return refusal('invalid-tier');
  const tag = requesterTag(requesterKey);
  if (!tag) return refusal('requester-required');
  if (typeof sql !== 'function') return refusal('no-database');

  const inflight = await inflightFor(tag, sql);
  if (inflight === null) return { state: 'not_checked', enqueued: false, reason: 'queue-unreadable' };
  if (inflight >= MAX_INFLIGHT_PER_REQUESTER) return { state: 'refused', enqueued: false, reason: 'too-many-in-flight', retryAfterSeconds: POLL_RETRY_SECONDS * 5 };

  const url = repoUrl.trim();
  const eventId = newEventId(kind, randomBytes);
  const out = await store.enqueueScan({
    eventId,
    repository: url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, ''),
    sha: typeof sha === 'string' && sha ? sha : 'HEAD',
    host: 'api',
    triggeredBy: `req:${tag}`,
    metadata: { url, requestKind: kind, tier },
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
  const tag = requesterTag(requesterKey);
  if (!tag || !isRequestEventId(eventId) || typeof sql !== 'function') return { state: 'not_found' };
  const row = await store.getScanByEventId(eventId, sql);
  if (!row || row.host !== 'api') return { state: 'not_found' };
  if (row.triggered_by !== `req:${tag}`) return { state: 'not_found' };

  const state = store.publicStatusFor(row.status);
  if (state === 'queued' || state === 'running') return { state, eventId, retryAfterSeconds: POLL_RETRY_SECONDS };
  if (state === 'completed' || state === 'not_checked') {
    if (!row.result_json) return { state: 'not_checked', eventId, reason: 'result-missing' };
    return { state, eventId, repository: row.repository, result: row.result_json };
  }
  // failed: a generic reason; the internal last_error stays server-side.
  return { state: 'failed', eventId, reason: 'scan-failed' };
}

/**
 * The tier a request-door row runs at. Only the free `quick` suite can be asked for, and only by a
 * row whose metadata names a request kind: anything else keeps the worker's own tier.
 */
function requestTierOf(metadata, workerTier) {
  const m = metadata && typeof metadata === 'object' ? metadata : {};
  return REQUEST_SCAN_KINDS.includes(m.requestKind) && m.tier === 'quick' ? 'quick' : workerTier;
}

/**
 * What the worker does differently for a request-door row: `merjax` (a public Merjax url, read anonymously behind
 * scan-executor's public gate) and `opts` (a free-suite kind reads the free suite's files). A plain api row gets neither.
 */
function doorReadOf(metadata, url) {
  const kind = metadata && metadata.requestKind;
  return { merjax: REQUEST_SCAN_KINDS.includes(kind) && isMerjaxRepoUrl(url), opts: FREE_SUITE_KINDS.includes(kind) ? { freeSuite: true } : {} };
}

module.exports = { doorReadOf, FREE_SUITE_KINDS, requestTierOf, REQUEST_SCAN_KINDS, POLL_RETRY_SECONDS, MAX_INFLIGHT_PER_REQUESTER, enqueueRequestScan, readRequestScan, isRequestEventId };
