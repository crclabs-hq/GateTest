/**
 * Pure helpers for the Signal Bus E1 inbound endpoint at
 * `website/app/api/events/push/route.ts`.
 *
 * The route's HMAC verification, body parsing, shape validation, and
 * enqueue flow live here so they can be unit-tested from
 * `tests/events-push.test.js` with `node --test`. Nothing in here
 * performs network I/O. `processPushEvent` accepts injected `sql`
 * (Neon tagged-template) and `fetchImpl` seams so tests mock at the
 * right boundary.
 *
 * Wire contract — DO NOT import from Gluecron; each repo keeps its own
 * copy per the HTTP-only coupling rule. Source: Gluecron.com/GATETEST_HOOK.md.
 *
 * POST /api/events/push
 * Auth — ONE secret, MERJAX_EMITTER_SECRET (alias GLUECRON_EMITTER_SECRET), accepted two ways:
 *   X-Signal-Signature: sha256=<hmac(MERJAX_EMITTER_SECRET, rawBody)>
 *   Authorization: Bearer <MERJAX_EMITTER_SECRET>
 * Body (JSON) — Signal Bus shape:
 *   { eventId, eventType:'push.received', repository, sha, ref,
 *     pullRequestNumber, baseSha?, emittedAt }
 * — or the shape Gluecron's src/lib/gate.ts notifyGateTestOfPush has emitted
 *   since before the Signal Bus existed (verified by vapron-4f 2026-09-02 on
 *   gluecron.com main @167ecb8 and the old platform box's Gluecron @07773a0):
 *   { eventId?, repository, ref, sha, baseSha?, source:'gluecron', mode:'async'|... }
 *   It is normalised into the Signal Bus shape (see normaliseLegacyPayload).
 *   The sender's own eventId (the merge gate sends one, with no eventType) is
 *   kept as the idempotency key; with none, a DETERMINISTIC eventId is derived,
 *   so a retry still hits the duplicate path.
 *   Both shapes land on one intake so Craig mints one secret and no Gluecron
 *   deploy is needed for the first push to queue.
 *
 * Responses:
 *   202 { queued: true, eventId }       — new event enqueued
 *   200 { duplicate: true, eventId }    — idempotency hit
 *   400 { error: 'malformed' }          — body / shape invalid
 *   401 { error: 'invalid signature' }  — HMAC mismatch
 *   429 { error: 'queue full' }         — depth >= 500, Retry-After: 30
 *   503 { error: 'secret not set' }     — env misconfigured
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const crypto = require('crypto');
const { checkWebhook } = require('./dead-repo-guard');
const { quotaRefusalResponse } = require('./scan-queue-fairness');
const { defaultBranchName, BASE_SOURCES, baseSourceName } = require('./diff-scope');
const { merjaxEnv } = require('./git-host-config');
const { resendUndeliveredVerdict, validEventId } = require('./gluecron-callback');
const { duplicateAnswer } = require('./events-push-duplicate');
const { findPullRequestForHead, isRerequest } = require('./scan-pr-lookup');
const { SUPERSEDES_MAX_LEN, QUEUE_REASON_MAX_LEN, MERGE_GATE_REASON } = require('./scan-queue-store');
const { safeEqual } = require('./github-signature');
const { extractDiffFileCount } = require('../../../src/core/diff-size-breaker');

// Backpressure threshold. Above this queue depth we 429.
const QUEUE_FULL_THRESHOLD = 500;
const RETRY_AFTER_SECONDS = 30;

/**
 * Verify the X-Signal-Signature header against the raw body using
 * HMAC-SHA256 keyed on the emitter secret. Returns boolean.
 *
 * @param {string} rawBody
 * @param {string|null} headerValue  e.g. 'sha256=abcdef...'
 * @param {string} secret
 */
function verifySignalSignature(rawBody, headerValue, secret) {
  if (!secret) return false;
  if (!headerValue || typeof headerValue !== 'string') return false;
  const expected =
    'sha256=' +
    crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return safeEqual(expected, headerValue);
}

/**
 * Verify `Authorization: Bearer <secret>` against the emitter secret.
 * Timing-safe; false on anything missing.
 */
function verifyBearer(headerValue, secret) {
  if (!secret || !headerValue || typeof headerValue !== 'string') return false;
  const m = headerValue.match(/^Bearer\s+(\S+)\s*$/i);
  if (!m) return false;
  return safeEqual(m[1], secret);
}

/**
 * Deterministic eventId for a body that did not carry one: a UUID-shaped
 * digest over what identifies the event, so a retried notify dedupes as
 * 200-duplicate instead of queueing a second scan. Same inputs and order
 * as Gluecron's own scheme (gluecron-com-78, PR #5624): the version tag,
 * repository, ref, sha, baseSha-or-empty, mode — joined with a newline.
 */
/** The queue row's metadata: the sender's own eventId, the default branch, the reason, the base's source and optional diffFiles metadata, when valid. */
function queueMetadata(sentEventId, defaultBranch, reason, baseSource, diffFileCount, diffFilesTruncated) {
  const meta = {};
  if (baseSource && baseSource !== BASE_SOURCES.UNKNOWN) meta.baseSource = baseSource;
  if (validEventId(sentEventId)) meta.eventId = sentEventId;
  if (defaultBranch) meta.defaultBranch = defaultBranch;
  if (reason) meta.reason = reason;
  if (Number.isInteger(diffFileCount) && diffFileCount >= 0) meta.diffFiles = diffFileCount;
  if (diffFilesTruncated === true) meta.diffFilesTruncated = true;
  return Object.keys(meta).length > 0 ? meta : null;
}

function deriveEventId({ repository, ref, sha, baseSha, mode }) {
  const h = crypto.createHash('sha256')
    .update(['gluecron-gatetest-v1', repository, ref || '', sha, baseSha || '', mode || 'async'].join('\n'))
    .digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * Gluecron's gate.ts emitter sends { repository, ref, sha, baseSha?, source,
 * mode, eventId? } — no eventType or emittedAt, and eventId only from the
 * merge gate. Rebuild the Signal Bus shape from it, keeping the sender's
 * eventId when it sent one. Anything carrying an eventType is returned as-is,
 * so an emitter that has moved to the Signal Bus shape is never touched.
 */
function normaliseLegacyPayload(parsed) {
  if (!parsed || typeof parsed !== 'object') return parsed;
  // Already Signal Bus shaped only when it carries an eventType; a body with
  // eventType but no eventId stays untouched so the validator still rejects it.
  if (parsed.eventType) return parsed;
  // A legacy body may carry its own eventId (the git host's merge gate does):
  // keep it as the idempotency key. A non-string or empty one is not a usable
  // key, so a non-string stays untouched (validator rejects) and empty derives.
  if (parsed.eventId && typeof parsed.eventId !== 'string') return parsed;
  if (typeof parsed.sha !== 'string' || typeof parsed.repository !== 'string') return parsed;
  const sha = parsed.sha.toLowerCase();
  const baseSha = typeof parsed.baseSha === 'string' ? parsed.baseSha.toLowerCase() : parsed.baseSha;
  return {
    eventId: parsed.eventId || deriveEventId({ repository: parsed.repository, ref: parsed.ref, sha, baseSha, mode: parsed.mode }),
    eventType: 'push.received',
    repository: parsed.repository,
    sha,
    ref: parsed.ref,
    pullRequestNumber: parsed.pullRequestNumber === undefined ? null : parsed.pullRequestNumber,
    baseSha: baseSha === undefined ? null : baseSha,
    emittedAt: parsed.emittedAt || new Date().toISOString(),
    legacyShape: true,
    ...(parsed.defaultBranch !== undefined ? { defaultBranch: parsed.defaultBranch } : {}),
    ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
    ...(parsed.baseSource !== undefined ? { baseSource: parsed.baseSource } : {}),
    ...(parsed.supersedes !== undefined ? { supersedes: parsed.supersedes } : {}),
    ...(parsed.diff_files !== undefined ? { diff_files: parsed.diff_files } : {}),
    ...(parsed.changed_files !== undefined ? { changed_files: parsed.changed_files } : {}),
    ...(parsed.diffFiles !== undefined ? { diffFiles: parsed.diffFiles } : {}),
    ...(parsed.changedFiles !== undefined ? { changedFiles: parsed.changedFiles } : {}),
    ...(parsed.files !== undefined ? { files: parsed.files } : {}),
    ...(parsed.commits !== undefined ? { commits: parsed.commits } : {}),
  };
}

/**
 * Validate the parsed JSON body against the Signal Bus E1 contract.
 * Returns `{ ok: true, payload }` or `{ ok: false, error }`.
 *
 * @param {unknown} parsed
 */
function validatePushPayload(parsed) {
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const p = /** @type {Record<string, unknown>} */ (parsed);

  if (typeof p.eventId !== 'string' || !p.eventId) {
    return { ok: false, error: 'eventId is required' };
  }
  if (p.eventType !== 'push.received') {
    return { ok: false, error: "eventType must be 'push.received'" };
  }
  if (typeof p.repository !== 'string' || !/^[^/]+\/[^/]+$/.test(p.repository)) {
    return { ok: false, error: "repository must be 'owner/name'" };
  }
  if (typeof p.sha !== 'string' || !/^[0-9a-f]{40}$/i.test(p.sha)) {
    return { ok: false, error: 'sha must be a 40-hex string' };
  }
  if (typeof p.ref !== 'string' || !p.ref) {
    return { ok: false, error: 'ref is required' };
  }
  if (typeof p.emittedAt !== 'string' || !p.emittedAt) {
    return { ok: false, error: 'emittedAt is required' };
  }

  let prNum = null;
  if (p.pullRequestNumber !== null && p.pullRequestNumber !== undefined) {
    const n = Number(p.pullRequestNumber);
    if (!Number.isInteger(n) || n < 0) {
      return { ok: false, error: 'pullRequestNumber must be an integer or null' };
    }
    prNum = n;
  }

  // baseSha (optional): the commit this push is compared against —
  // post-receive's oldSha, or the merge-base for a merge-gate scan. On a new
  // branch the host sends the merge-base with its default branch (Merjax PR
  // 8700, live 2026-11-15) and omits it only when there is none (no common
  // ancestor, the default branch's first push, a tag, a failed lookup).
  // Without it every push is whole-repo
  // enforced (gate-verdict.js), which is the loud mode; with it only code
  // this push touched can fail. Anything that isn't a 40-hex sha is
  // rejected rather than silently dropped — a malformed base that vanished
  // would look exactly like Gluecron never sending one.
  let baseSha = null;
  if (p.baseSha !== null && p.baseSha !== undefined) {
    if (typeof p.baseSha !== 'string' || !/^[0-9a-f]{40}$/i.test(p.baseSha)) {
      return { ok: false, error: 'baseSha must be a 40-hex string when present' };
    }
    if (/^0{40}$/.test(p.baseSha)) {
      return { ok: false, error: 'baseSha must be omitted on branch creation, not all-zero' };
    }
    baseSha = p.baseSha.toLowerCase();
  }

  // supersedes (optional, Merjax 2026-11-19): the eventId of an earlier request for the same
  // PR at a different head, so its still-queued scan is dropped. Validated like every field:
  // a value that is present but not a usable id is rejected, never ignored.
  let supersedes = null;
  if (p.supersedes !== null && p.supersedes !== undefined) {
    if (typeof p.supersedes !== 'string' || !p.supersedes || p.supersedes.length > SUPERSEDES_MAX_LEN) {
      return { ok: false, error: `supersedes must be a non-empty string of at most ${SUPERSEDES_MAX_LEN} chars when present` };
    }
    supersedes = p.supersedes;
  }

  // reason (optional): why the host asks. `merge_gate` (an armed head its merge gate waits on) and
  // `rerequest` (a person waiting on a head) are claimed first (scan-queue-store.js
  // MERGE_GATE_REASON, REREQUEST_REASON); any other well-formed value is kept on
  // the row but gets no priority. A malformed one is a 400, never silently dropped.
  let reason = null;
  if (p.reason !== null && p.reason !== undefined) {
    if (typeof p.reason !== 'string' || !/^[a-z0-9][a-z0-9_.-]*$/i.test(p.reason) || p.reason.length > QUEUE_REASON_MAX_LEN) {
      return { ok: false, error: `reason must be a word of at most ${QUEUE_REASON_MAX_LEN} characters (letters, digits, "_", "." or "-") when present` };
    }
    reason = p.reason.toLowerCase();
  }

  // baseSource (optional): what `baseSha` IS. Only `push-before` (the branch's previous tip: post-receive's
  // oldSha) lets the scan narrow a merge-of-the-target-branch head to the PR's own files; a merge-base or
  // a PR base would swap the base for the PR's own tip and leave the PR's files unread. A merge-gate
  // request's base is the merge-base whatever the sender says; absent or unrecognised is `unknown`, which
  // is never narrowed (a wider scan costs time, a narrower wrong one is a false green).
  let baseSource = baseSha ? baseSourceName(p.baseSource) : BASE_SOURCES.UNKNOWN;
  if (reason === MERGE_GATE_REASON && baseSha) baseSource = BASE_SOURCES.MERGE_BASE;

  const diffInfo = extractDiffFileCount(p);

  return {
    ok: true,
    payload: {
      eventId: p.eventId,
      eventType: p.eventType,
      repository: p.repository,
      sha: p.sha,
      ref: p.ref,
      pullRequestNumber: prNum,
      baseSha,
      supersedes,
      emittedAt: p.emittedAt,
      // Merjax's `defaultBranch` (every request body): kept only when it is a plausible branch name.
      defaultBranch: defaultBranchName(p.defaultBranch),
      reason,
      baseSource,
      ...(diffInfo.diffFileCount !== null ? { diffFileCount: diffInfo.diffFileCount } : {}),
      ...(diffInfo.truncated === true ? { diffFilesTruncated: true } : {}),
    },
  };
}

/**
 * End-to-end handler for a POST /api/events/push request. Returns a
 * plain `{ status, body, headers? }` object so the route can translate
 * to a NextResponse without knowing the orchestration details.
 *
 * @param {object} args
 * @param {string} args.rawBody
 * @param {string|null} args.signatureHeader
 * @param {Record<string, string | undefined>} args.env
 * @param {Function} args.sql                                 Neon tagged template
 * @param {Object} args.queueStore                            scan-queue-store module (or test double)
 * @param {(url:string, init:object)=>Promise<unknown>} [args.fetchImpl]  for the async kick
 * @param {string} [args.baseUrl]                             for the async kick URL
 */
async function processPushEvent({
  rawBody,
  signatureHeader,
  authorizationHeader,
  env,
  sql,
  queueStore,
  fetchImpl,
  baseUrl,
  sleepImpl,
  postStatusImpl,
  upsertPrCommentImpl,
  lookupPullRequest = findPullRequestForHead,
}) {
  const secret = merjaxEnv('EMITTER_SECRET', env);
  if (!secret) {
    return {
      status: 503,
      body: { error: 'MERJAX_EMITTER_SECRET is not set (the old name GLUECRON_EMITTER_SECRET still works)' },
    };
  }

  // HMAC when the header is present; bearer otherwise. A body that carries
  // a signature is judged on the signature alone — a valid bearer must not
  // rescue a bad signature.
  const authed = signatureHeader
    ? verifySignalSignature(rawBody, signatureHeader, secret)
    : verifyBearer(authorizationHeader, secret);
  if (!authed) {
    return { status: 401, body: { error: 'invalid signature' } };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: 'malformed: invalid JSON' } };
  }

  const validation = validatePushPayload(normaliseLegacyPayload(parsed));
  if (!validation.ok) {
    return { status: 400, body: { error: `malformed: ${validation.error}` } };
  }
  const payload = validation.payload;
  const sentEventId = parsed && typeof parsed === 'object' ? parsed.eventId : undefined;

  // A re-request names no PR (Merjax sends `attempt`, not `pullRequestNumber`). The head we already
  // scanned as a PR is that PR: carry its number so the scan is diff-scoped and coalesces with it.
  // A push, or a re-request for a head never seen as a PR, stays PR-less.
  if (payload.pullRequestNumber === null && isRerequest(parsed, payload)) {
    const found = await lookupPullRequest(sql, { repository: payload.repository, sha: payload.sha, host: 'gluecron' });
    if (found) payload.pullRequestNumber = found;
  }

  // A repository that failed not-found / no-access N times in a row is skipped (stated, listed in admin, self-clearing);
  // an explicit re-request is a person asking, so it always runs.
  const dead = isRerequest(parsed, payload) ? { skip: false } : await checkWebhook({ sql, host: 'gluecron', repository: payload.repository }); // retired-ok: stored host name
  if (dead.skip) return { status: 202, body: { queued: false, skipped: dead.reason, since: dead.since } };

  // Backpressure — don't let the queue balloon past THRESHOLD.
  let depth = 0;
  try {
    depth = await queueStore.getQueueDepth(sql);
  } catch (err) { // error-ok — queue depth check fails open; still enqueue rather than drop the event
    console.error('[events-push] getQueueDepth failed:', err && err.message ? err.message : err);
    // Fail open — if we can't read depth, still try to enqueue.
  }
  if (depth >= QUEUE_FULL_THRESHOLD) {
    return {
      status: 429,
      body: { error: 'queue full', depth },
      headers: { 'Retry-After': String(RETRY_AFTER_SECONDS) },
    };
  }

  let enq;
  const rowMetadata = queueMetadata(sentEventId, payload.defaultBranch, payload.reason, payload.baseSource, payload.diffFileCount, payload.diffFilesTruncated);
  try {
    enq = await queueStore.enqueueScan({
      eventId: payload.eventId,
      repository: payload.repository,
      sha: payload.sha,
      ref: payload.ref,
      pullRequestNumber: payload.pullRequestNumber,
      baseSha: payload.baseSha || null,
      host: 'gluecron',
      // Only an event whose sender supplied its own id carries a per-request signal. A
      // derived id (repo+ref+sha) is the same for a re-ask as for a redelivery, so those
      // rows are never supersedable.
      supersedes: typeof sentEventId === 'string' && sentEventId.length > 0,
      // The host named the request this one replaces: only that queued row is superseded.
      supersedesEventId: payload.supersedes,
      ...(Number.isInteger(payload.diffFileCount) ? { diffFiles: payload.diffFileCount } : {}),
      ...(payload.diffFilesTruncated === true ? { diffFilesTruncated: true } : {}),
      // The id the sender itself put in the body, kept so the status callback can
      // echo it. Never the derived idempotency key: that is ours, not the host's.
      ...(rowMetadata ? { metadata: rowMetadata } : {}),
      env,
      sql,
    });
  } catch (err) {
    const msg = err && err.message ? err.message : 'enqueue failed';
    console.error('[events-push] enqueueScan failed:', msg);
    return { status: 500, body: { error: msg } };
  }
  const quotaRefused = quotaRefusalResponse(enq);
  if (quotaRefused) {
    return {
      status: quotaRefused.status,
      body: { ...quotaRefused.body, eventId: payload.eventId },
      headers: { 'Retry-After': quotaRefused.retryAfter },
    };
  }

  // Fire-and-forget kick to the worker so a push during a cron gap still
  // runs promptly. No await — caller gets a fast 202. Failure is logged
  // and discarded; the 1-minute cron will pick the row up anyway.
  if (!enq.duplicate && fetchImpl && baseUrl) {
    try {
      const url = `${baseUrl}/api/scan/worker/tick`;
      const p = fetchImpl(url, {
        method: 'POST',
        headers: {
          'X-Vercel-Cron-Secret': env.CRON_SECRET || '',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      if (p && typeof p.catch === 'function') {
        p.catch((err) => {
          console.error(
            '[events-push] worker kick failed:',
            err && err.message ? err.message : err
          );
        });
      }
    } catch (err) {
      console.error(
        '[events-push] worker kick threw:',
        err && err.message ? err.message : err
      );
    }
  }

  if (enq.duplicate) {
    // A completed or dead-lettered scan whose verdict channels never reached the host
    // is re-sent once here (capped), so a transient refusal cannot block a merge for good.
    const resend = await resendUndeliveredVerdict({
      eventId: payload.eventId, repository: payload.repository, sha: payload.sha,
      sql, queueStore, env, fetchImpl, sleepImpl, postStatusImpl, upsertPrCommentImpl,
    });
    const body = { duplicate: true, eventId: payload.eventId };
    // The stored verdict or state, for the same repository only (events-push-duplicate.js).
    Object.assign(body, await duplicateAnswer({ eventId: payload.eventId, repository: payload.repository, sql, queueStore }));
    if (resend.resent || resend.attempted || resend.reason === 'resend-cap' || resend.status) body.callback = resend.resent ? 'delivered' : 'undelivered';
    return { status: 200, body };
  }
  // Say what was dropped, so the sender can see its supersedes took effect (or did not).
  const supersededCount = Number(enq.superseded) || 0;
  return {
    status: 202,
    body: { queued: true, eventId: payload.eventId, ...(payload.supersedes || supersededCount > 0 ? { superseded: supersededCount } : {}) },
  };
}

module.exports = {
  verifyBearer,
  deriveEventId,
  normaliseLegacyPayload,
  QUEUE_FULL_THRESHOLD,
  RETRY_AFTER_SECONDS,
  verifySignalSignature,
  validatePushPayload,
  processPushEvent,
};
