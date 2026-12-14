'use strict';

/**
 * ADR-010 stage 3 (GT-F.116): enqueue-then-poll for in-request scans. Never imports the engine (a test pins it).
 * The Stripe webhook is not a kind here (Boss Rule 1) and is refused by name.
 * States, never a silent empty: queued | running | completed | not_checked | failed | not_found | refused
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
const MAX_INFLIGHT_PER_REQUESTER = 2;

const defaultStore = () => require('./scan-queue-store'); // lazy: the store pulls the schema checker

const requesterTag = (key) => (typeof key === 'string' && key ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) : null);
const newEventId = (kind, randomBytes = crypto.randomBytes) => `${EVENT_PREFIX}:${kind}:${randomBytes(16).toString('hex')}`;
const refusal = (reason) => ({ state: 'refused', enqueued: false, reason });

function isRequestEventId(eventId) {
  const m = typeof eventId === 'string' ? /^req:([a-z-]+):[0-9a-f]{32}$/.exec(eventId) : null;
  return Boolean(m) && REQUEST_SCAN_KINDS.includes(m[1]);
}

/** In-flight request rows held by one requester tag; null when the count cannot be read. */
async function inflightFor(tag, sql) {
  try {
    const rows = await sql`SELECT count(*)::int AS n FROM scan_queue WHERE host = 'api' AND triggered_by = ${`req:${tag}`} AND status IN ('queued', 'running', 'failed')`;
    // 'failed' is the legacy retrying status; a terminal failure is 'dead' and frees its slot.
    const n = Number(rows && rows[0] && rows[0].n);
    return Number.isFinite(n) ? n : null;
  } catch { // error-ok: an unreadable count is reported as not_checked by the caller, never admitted
    return null;
  }
}

/** `repoUrl` must pass isDoorRepoUrl (stored as metadata.url); `requesterKey` is required (no shared anonymous tag). */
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

/** Poll one request scan. Unknown, foreign or another requester's id all read `not_found`: no existence oracle. */
async function readRequestScan({ eventId, requesterKey, sql, store = defaultStore() } = {}) {
  const tag = requesterTag(requesterKey);
  if (!tag || !isRequestEventId(eventId) || typeof sql !== 'function') return { state: 'not_found' };
  const row = await store.getScanByEventId(eventId, sql);
  if (!row || row.host !== 'api' || row.triggered_by !== `req:${tag}`) return { state: 'not_found' };

  const state = store.publicStatusFor(row.status);
  if (state === 'queued' || state === 'running') return { state, eventId, retryAfterSeconds: POLL_RETRY_SECONDS };
  if (state === 'completed' || state === 'not_checked') {
    return row.result_json ? { state, eventId, repository: row.repository, result: row.result_json } : { state: 'not_checked', eventId, reason: 'result-missing' };
  }
  return { state: 'failed', eventId, reason: 'scan-failed' };
}

const GRADE_RESCAN_KIND = 'grade-rescan';

/** Only the free `quick` suite can be asked for, by a row naming a request kind (or grade-rescan); else the worker's own tier. */
function requestTierOf(metadata, workerTier) {
  const m = metadata && typeof metadata === 'object' ? metadata : {};
  return (REQUEST_SCAN_KINDS.includes(m.requestKind) || m.requestKind === GRADE_RESCAN_KIND) && m.tier === 'quick' ? 'quick' : workerTier;
}

/** `merjax`: public Merjax url read anonymously behind the public gate; `opts`: free-suite kinds read the free suite's files and public doors enforce untrusted trust. */
function doorReadOf(metadata, url) {
  const kind = metadata && metadata.requestKind;
  const merjax = REQUEST_SCAN_KINDS.includes(kind) && isMerjaxRepoUrl(url);
  const opts = FREE_SUITE_KINDS.includes(kind) ? { freeSuite: true } : {};
  if (opts.freeSuite || merjax || kind === GRADE_RESCAN_KIND) opts.trust = 'untrusted';
  return { merjax, opts };
}

module.exports = { doorReadOf, FREE_SUITE_KINDS, GRADE_RESCAN_KIND, requestTierOf, REQUEST_SCAN_KINDS, POLL_RETRY_SECONDS, MAX_INFLIGHT_PER_REQUESTER, enqueueRequestScan, readRequestScan, isRequestEventId };
