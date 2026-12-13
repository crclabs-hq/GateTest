/**
 * Signal Bus E1 — scan_queue persistence helper.
 *
 * The queue table backs the async push-event pipeline from Gluecron.
 * Rows are INSERTed by /api/events/push (inbound HMAC'd webhook) and
 * claimed by the cron-driven consumer at /api/scan/worker/tick.
 * event_id is the caller-supplied idempotency key.
 *
 * Storage: the existing Neon Postgres database (no new service dependency).
 * Serverless rules: no in-memory state, function-scoped only. Every helper
 * receives the sql tagged-template so the caller (route handler or test)
 * decides where the connection comes from. Mirrors the design of
 * installation-store.js.
 *
 * Status lifecycle:
 *   queued      → claimed by claimNextJob (→ running, started_at stamped)
 *   running     → markDone / markFailed / markNotChecked / reclaimStuck
 *                 (reclaimStuck requeues below MAX_ATTEMPTS, dead-letters at it)
 *                 A running row holds one scan_slots slot (GT-3.13, below);
 *                 every one of those exits frees the slot in the SAME statement.
 *   done        → terminal (result_json retained for debugging / audit)
 *   failed      → terminal-but-retryable if attempts < 5
 *   dead        → terminal; exceeded retry budget, error callback sent
 *   not_checked → terminal; the worker COULD NOT execute the row honestly
 *                 (e.g. an `api`-host bare-URL scan needing an unconfigured
 *                 browser runtime, KI #111/#113 Phase 2) — Doctrine #1's
 *                 third state. Never 'done' with zero findings, which would
 *                 read to the customer as "scanned clean".
 */

const { assertSchema } = require('./migrate/require-schema');
const { QUEUE_HEALTH_WINDOW_HOURS } = require('./queue-recency');
const { isTerminalEngineReason } = require('./scan-memory-budget');
const { deferForMemorySql } = require('./scan-memory-deferral');
const { withRunMs } = require('./scan-runtime');
const { sanitizeCallbackChannels, sanitizeErrorScanResult } = require('./callback-resend');
const { jsonbSafeStringify } = require('../../../src/core/finding-text');
const {
  TIER_SCAN_BUDGET_MS, HOSTED_SCAN_BUDGET_MS, HOSTED_LOAD_ALLOWANCE_MS, STUCK_MARGIN_MINUTES,
  STUCK_GRACE_MS, STUCK_RUNNING_MINUTES, STUCK_TIER_MINUTES_MAP, normalizeBudgetTier,
  getHostedScanBudgetMs, getStuckScanThresholdMinutes, getStuckScanThresholdMs,
} = require('./hosted-budget');
const {
  extractOwner, planFairDrainOrder, evaluateOwnerCapCompliance, MIN_PER_OWNER_CAP, MAX_PER_OWNER_CAP,
} = require('../../../src/core/queue-owner-round-robin');
const { applyDiffFilesMetadata, buildNotCheckedResult } = require('../../../src/core/diff-size-breaker');
const { INSTALL_REASON, INSTALL_FIRST_VERDICT_KEY } = require('../../../src/core/scan-queue-install'); // GT-C.31: claimed first (bucket -2)
const {
  QUEUE_PAUSED_CONTROL_KEY, DEFERRED_PAUSED, QUEUE_PAUSED_REASON,
  isQueuePausedByEnv, buildPausedOutcome, readScanQueuePauseState, setScanQueuePaused,
} = require('./scan-queue-pause');
const {
  resolveTenantDailyQuota, quotaRefusalResponse, checkTenantQueueQuota, selectFairQueueCandidate,
  assignTenantShard, parseWorkerShardsConfig, resolveQueueShardCount, claimNextJobInShards, withShardScopedClaim,
  selectNextFairJob, evaluateTenantQuota, simulateFairnessP95,
} = require('./scan-queue-fairness');
const { SCAN_QUEUE_NOTIFY_CHANNEL, notifyScanQueueReady, createScanQueueListener: createScanQueueListenerCore } = require('../../../src/core/scan-queue-notify');
function createScanQueueListener(opts = {}) {
  const needsPg = opts && typeof opts === 'object' && !opts.clientFactory && typeof opts.connectionString === 'string' && opts.connectionString.trim();
  const factory = needsPg ? ({ connectionString, connectTimeoutMs }) => new (require('pg').Client)({ connectionString, connectionTimeoutMillis: connectTimeoutMs, keepAlive: true, application_name: 'gatetest-scan-worker-listen' }) : opts && opts.clientFactory;
  return createScanQueueListenerCore(needsPg ? { ...opts, clientFactory: factory } : opts);
}

const MAX_ATTEMPTS = 5; /** Per-tier stuck thresholds (minutes) from hosted-budget.js (D-AS), bound as JSONB in reclaimStuck/countRunning. */
const STUCK_TIER_MINUTES_JSON = jsonbSafeStringify(STUCK_TIER_MINUTES_MAP);

/**
 * Claim priority (KI 162, 2026-11-19). A request the git host's MERGE GATE is waiting on
 * (Merjax sends `reason: "merge_gate"` for an armed head), or one a person re-requested
 * (`reason: "rerequest"`), is claimed before ordinary scans:
 * a late verdict there throws away a green merge-train run on another platform. Starvation
 * guard: an ordinary row that has been due for PRIORITY_STARVE_MINUTES is "starved" and forms a
 * SECOND class, claimed after the merge-gate class and before fresh ordinary rows, each oldest first.
 * (It once joined the first class: a backlog of hours-old pushes then outranked a fresh armed head.)
 * So that the first class cannot starve the second for ever, one claim in every FAIRNESS_EVERY goes
 * to the oldest starved row when there is one. Any other `reason` is stored but gets no priority. QUEUE_REASON_MAX_LEN is the one bound
 * events-push.js validates against.
 */
const MERGE_GATE_REASON = 'merge_gate';
// A person re-requested a scan of a head and is waiting on it (Merjax's emitter sends exactly
// `push`, `merge_gate` and `rerequest`): the same first class as the merge gate (gatetest-8e).
const REREQUEST_REASON = 'rerequest';
const PRIORITY_STARVE_MINUTES = 60;
/**
 * Fairness bound: when the last FAIRNESS_EVERY - 1 claims (the newest started_at rows, read from the table, so
 * no counter lives in a process) were all merge-gate / re-request rows, the next claim goes to the oldest
 * starved ordinary row if any. Four: the drain runs two lanes, each holding a row for a scan (~6.5 min), so one
 * claim in four gives a starved row a quarter of the capacity under a constant merge-gate stream, while
 * merge-gate keeps three quarters. Two lanes claiming in one snapshot may both take a starved row: harmless.
 */
const FAIRNESS_EVERY = 4;
/**
 * Fairness (2026-11-21): one (host, owner) may hold at most ceil(N / OWNER_CAP_DIVISOR) running scans while
 * another owner has a claimable row (work-conserving: with nobody else waiting it uses every slot), and
 * equal-priority rows go to the owner with the fewest running first, then by age. Soft under two truly
 * simultaneous claims (each statement reads one snapshot); the drain's two lanes can overshoot by one.
 */
const OWNER_CAP_DIVISOR = 2;
const QUEUE_REASON_MAX_LEN = 32;
/**
 * A reclaimed row (its worker died mid-scan) goes to the BACK of the line:
 * next_run_at = NOW() + RECLAIM_BACKOFF_BASE_SECONDS * 2^(attempts-1), capped
 * at RECLAIM_BACKOFF_MAX_SECONDS (1, 2, 4, 8 min). The claim orders by
 * next_run_at, so without this the reclaimed row was first again at once and a
 * job that kills its worker (OOM) held the head of the queue for
 * MAX_ATTEMPTS x STUCK_RUNNING_MINUTES.
 */
const RECLAIM_BACKOFF_BASE_SECONDS = 60;
const RECLAIM_BACKOFF_MAX_SECONDS = 480;
const SHUTDOWN_RELEASE_NOTE = 'interrupted by a deploy restart; requeued without using an attempt';
const RETRY_BACKOFF_SECONDS = [30, 120, 300, 900, 1800]; // 30s, 2m, 5m, 15m, 30m

/**
 * GT-3.13 — an atomic global cap on concurrent hosted scans.
 *
 * `scan_slots` holds one row per unit of capacity. A job may only be claimed
 * together with a free slot, in the SAME statement (claimNextJobOutcome), and
 * a job leaves `running` together with its slot being freed (markDone /
 * markFailed / markNotChecked / reclaimStuck). Capacity is therefore a set of
 * row locks, not a count: the Neon driver is one HTTP request per statement
 * (no session locks, no multi-statement transaction), and under READ COMMITTED
 * a `SELECT COUNT(*) ... running` — in an earlier statement, or inside the
 * claim's own CTE — is read from a snapshot that N concurrent kicks all share,
 * so all of them see room. A `FOR UPDATE SKIP LOCKED` row lock is re-checked
 * against the newest row version, which is what makes the slot, and not a
 * count, the thing that is atomic.
 *
 * GATETEST_SCAN_CONCURRENCY is the cap N. Slots 1..N are claimable; a slot
 * numbered above N (left over after N was lowered) is never handed out, and
 * while one is still held by a running scan no new claim starts at all, so a
 * lowered cap is honoured by every scan that STARTS after the change (scans
 * already running cannot be recalled).
 */
const SCAN_CONCURRENCY_DEFAULT = 2;
/** Upper bound — a typo like 2000 must not seed two thousand rows or lift the cap. */
const SCAN_CONCURRENCY_MAX = 32;
/** The claim orders the best this-many rows once and locks within them: more than any claimers can hold, so one is always free. */
const CLAIM_WINDOW = SCAN_CONCURRENCY_MAX + 1;
/**
 * Slot heartbeat. The worker that holds a slot refreshes its `claimed_at`
 * every SLOT_HEARTBEAT_SECONDS while the scan runs (heartbeatSlot, keyed on
 * the claim token), and a slot whose `claimed_at` is older than
 * SLOT_STALE_SECONDS — three missed beats — is free to the next claim.
 *
 * Why: the box restarts `gatetest-web` on every deploy without draining
 * in-flight ticks, which orphans the slots of whatever was running. If a slot
 * stayed held until its job became reclaimable (STUCK_RUNNING_MINUTES = 10),
 * a deploy during two running scans would stop ALL throughput for ~12 minutes.
 * With the heartbeat, a dead worker's slot frees ~90 s after its last beat.
 * Job reclaim (reclaimStuck, on started_at) keeps its own 10-minute threshold:
 * a slow scan is never handed to a second worker, but it no longer holds
 * capacity hostage after its worker is gone.
 *
 * The staleness test reads ONLY the slot's own row. That is what keeps it safe
 * under READ COMMITTED snapshots: a slot that was just claimed, or just
 * heartbeated by a commit after this statement's snapshot, is re-read at its
 * newest version when the row lock is taken (the same re-check that stops two
 * claims taking one slot), and that version is fresh, so it is not stale.
 * (An earlier draft also freed a slot whose job row was no longer running. The
 * heartbeat makes that redundant — a lost release stops being beaten and goes
 * stale by itself — and it was the one test that read another table's
 * possibly-stale snapshot, so it was removed rather than kept.)
 *
 * TRADE-OFF: a LIVE scan whose event loop is blocked for more than
 * SLOT_STALE_SECONDS (a CPU-bound synchronous module) cannot send its beats,
 * loses its slot, and the cap can briefly be exceeded by one. Capacity is
 * soft-bounded in that case; the alternative — holding a dead worker's slot —
 * stalls the queue, which is worse. When the late worker's next beat finds its
 * slot gone it logs that (heartbeatSlot returns false); its writes stay
 * guarded by the claim token as before.
 */
const SLOT_HEARTBEAT_SECONDS = 30;
const SLOT_STALE_SECONDS = 90;
/** The tick result's `deferred` value when due work is waiting for a free slot. */
const DEFERRED_CONCURRENCY_CAP = 'concurrency-cap';

/**
 * The cap, from GATETEST_SCAN_CONCURRENCY. One definition (Doctrine #4):
 * the claim and the slot seeding both read it here. Unset / blank → the
 * default; a value that is not a positive integer → the default, with a
 * warning (never a silent change, never a stopped queue); above the maximum →
 * the maximum, with a warning.
 *
 * @param {Record<string,string|undefined>} [env]
 * @returns {number}
 */
function scanConcurrency(env = process.env) {
  const raw = env && env.GATETEST_SCAN_CONCURRENCY;
  if (raw === undefined || raw === null || String(raw).trim() === '') return SCAN_CONCURRENCY_DEFAULT;
  const text = String(raw).trim();
  if (!/^[1-9]\d*$/.test(text)) {
    console.warn(`[scan-queue] GATETEST_SCAN_CONCURRENCY=${JSON.stringify(text.slice(0, 40))} is not a positive integer — using ${SCAN_CONCURRENCY_DEFAULT}`);
    return SCAN_CONCURRENCY_DEFAULT;
  }
  const n = Number(text);
  if (n > SCAN_CONCURRENCY_MAX) {
    console.warn(`[scan-queue] GATETEST_SCAN_CONCURRENCY=${n} exceeds ${SCAN_CONCURRENCY_MAX} — using ${SCAN_CONCURRENCY_MAX}`);
    return SCAN_CONCURRENCY_MAX;
  }
  return n;
}

/** A caller-supplied cap (tests, or a caller that already resolved it): same bounds as the env. */
function resolveConcurrency(opts, op) {
  if (opts && opts.concurrency !== undefined && opts.concurrency !== null) {
    const n = opts.concurrency;
    if (!Number.isInteger(n) || n < 1 || n > SCAN_CONCURRENCY_MAX) {
      throw new Error(`${op}: concurrency must be an integer from 1 to ${SCAN_CONCURRENCY_MAX}`);
    }
    return n;
  }
  return scanConcurrency(opts && opts.env);
}

/**
 * Where a queue row came from — the ONE definition (Doctrine #4).
 *
 *   gluecron — Signal Bus push event (/api/events/push). The default when a
 *              caller passes no host, because that was the queue's only
 *              producer when the column was added.
 *   github   — GitHub App webhook (/api/webhook) or install onboarding.
 *   api      — public REST API (/api/v1/scans), attributed by API key.
 *
 * Until KI #113 (2026-09-16) `enqueueScan` coerced EVERY value that was not
 * 'github' to 'gluecron' — an API-initiated row was stored as a Gluecron
 * push, the worker then posted its verdict to Gluecron's callback for a
 * repository that was never there, and `triggeredBy` was dropped on the
 * floor so /api/v1/scans/:id could never match a row to the key that made
 * it. An UNKNOWN host is now rejected, never relabelled: mislabelling a row
 * as a trusted producer is inventing trust.
 *
 * REPO_HOSTS is the subset the worker can fetch source from and post a
 * verdict back to. Rows from any other host are recorded and readable, but
 * the worker must not treat them as a repository push.
 */
const KNOWN_HOSTS = Object.freeze(['gluecron', 'github', 'api']);
const REPO_HOSTS = Object.freeze(['gluecron', 'github']);
const DEFAULT_HOST = 'gluecron';
const TRIGGERED_BY_MAX_LEN = 200;
/** The longest host event id a `supersedes` may name (Merjax sends uuids; one home for the API and the store). */
const SUPERSEDES_MAX_LEN = 200;

/**
 * Validate a caller-supplied host against KNOWN_HOSTS.
 *   undefined / null / ''  → DEFAULT_HOST (documented default, see above)
 *   a known host           → itself
 *   anything else          → throws — never silently trusted (Forbidden #16)
 *
 * @param {unknown} host
 * @returns {'gluecron'|'github'|'api'}
 */
/** Hosts whose newer head replaces an older queued one (never `api`: those are paid one-off scans). */
const SUPERSEDING_HOSTS = Object.freeze(['github', 'gluecron']);

/**
 * The same-head join (2026-11-20). Merjax sends a push event and, about a minute later, a
 * merge_gate arming request for one repository + sha + base; both are ~6.5 min scans of one head,
 * and two at once on a 2-CPU box pushed crossFileTaint past the engine deadline. Two queued host
 * events are the SAME REQUEST when they agree on host, lower(repository), sha, ref, base_sha,
 * triggered_by, the PR on github, and every metadata key but these per-request ones (`reason`
 * included: push, merge_gate and rerequest differ only in who is waiting). Both must come from a
 * host event: supersedable, or stating a `reason`. A request is never scanned while its twin runs
 * (the claim skips it) and is answered with its twin's result when that finishes (markDone, the
 * #9309 coalescing, one callback per group). One definition of the keys and hosts; the claim and
 * markDone SQL below read them bound.
 */
const JOIN_IGNORED_METADATA_KEYS = Object.freeze(['eventId', 'supersedable', 'supersededBy', 'callback', 'readRetry', 'coalescedFrom', 'reason', 'diffFiles', 'diffFilesTruncated']);
const JOIN_IGNORED_JSON = jsonbSafeStringify(JOIN_IGNORED_METADATA_KEYS);
const JOIN_HOSTS_JSON = jsonbSafeStringify(SUPERSEDING_HOSTS);
/**
 * The push-covered-by-PR relation (GitHub only, 2026-11-21). A push to a branch and the pull_request event
 * for the same head arrive as two events for one sha and ref; the push has no PR number and a different
 * base (the push's `before`, not the PR's base), so they are NOT the same request and neither answers the
 * other symmetrically. The PR-bearing row is the superset (it posts the sticky comment and the commit
 * status for the sha), so it covers a PR-less push row of the same repository + sha + ref: the claim
 * never starts the push row while a PR row for that head is queued or running, and the PR row's result
 * finishes it in markDone. The reverse (a PR row answered from a push scan) is never done: that would
 * attribute findings against the wrong base. The stated repo visibility is the one metadata key that
 * differs for a reason (only the pull_request payload carries it), so it joins the ignored keys here.
 */
const COVER_IGNORED_METADATA_KEYS = Object.freeze([...JOIN_IGNORED_METADATA_KEYS, 'repoVisibility']);
const COVER_IGNORED_JSON = jsonbSafeStringify(COVER_IGNORED_METADATA_KEYS);

function normalizeHost(host) {
  if (host === undefined || host === null || host === '') return DEFAULT_HOST;
  if (typeof host === 'string' && KNOWN_HOSTS.includes(host)) return host;
  throw new Error(
    `enqueueScan: unknown host ${JSON.stringify(host)} — allowed: ${KNOWN_HOSTS.join(', ')}`
  );
}

/**
 * Check the `scan_queue` schema is in place, then seed the slots. The tables,
 * columns and indexes are owned by website/migrations/schema/0001_baseline.sql
 * (ADR-003); this runs no DDL. A database behind version 1, or a ledger that
 * cannot be read, throws SchemaNotCheckedError (code 'schema_not_checked')
 * before any statement touches scan_queue.
 *
 * @param {Function} sql - tagged-template SQL function
 * @param {{concurrency?:number, env?:object}} [opts]  the slot cap to seed (default: GATETEST_SCAN_CONCURRENCY)
 */
async function ensureScanQueueTable(sql, opts = {}) {
  await assertSchema(1);
  await ensureScanSlots(sql, opts);
}

/**
 * Check the schema (assertSchema(1)) and seed `scan_slots` slots 1..N.
 * Idempotent (INSERT ... ON CONFLICT DO NOTHING); the table itself is created by the baseline.
 * Raising N adds slots; lowering N removes none — the extra rows stay, are
 * never claimable (the claim only takes `slot <= N`), and drain as their
 * scans finish. A slot is free when job_id IS NULL; job_id / attempts /
 * claimed_at are all NULL or all set (the CHECK), `attempts` being the claim
 * token of the run that holds it.
 *
 * @param {Function} sql
 * @param {{concurrency?:number, env?:object}} [opts]
 */
async function ensureScanSlots(sql, opts = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('ensureScanSlots: sql tagged-template is required');
  }
  const n = resolveConcurrency(opts, 'ensureScanSlots');
  await assertSchema(1);
  await sql`INSERT INTO scan_slots (slot)
    SELECT g FROM generate_series(1, ${n}::int) AS g
    ON CONFLICT (slot) DO NOTHING`;
}

/**
 * The control event feed (ADR-015 2.4, A06). A queue transition emits a
 * `control_events` row AFTER it has committed, as a separate best-effort
 * statement, so a console table can never fail, delay or repeat a scan
 * transition. The feed is for live invalidation in the console; it is NOT the
 * source of truth (an operator reads state from `scan_queue`) and it may have
 * gaps. An event that cannot be written inside EVENT_WAIT_MS is dropped and
 * logged (`[scan-queue] event dropped`), never retried and never thrown. There
 * is no process-local counter (no in-memory state across requests): the log
 * line is the only trace of a gap. Events carry {id, attempts} only.
 */
const QUEUE_EVENT_KINDS = Object.freeze({
  enqueued: 'queue.enqueued',
  claimed: 'queue.claimed',
  done: 'queue.done',
  retry: 'queue.retry',
  dead: 'queue.dead',
  notChecked: 'queue.not_checked',
  reclaimed: 'queue.reclaimed',
});
const EVENT_WAIT_MS = 1000;

/**
 * Breaker and connections. The first dropped or timed-out event in a request trips the
 * request's `sink`; every later emit in that request is skipped at once and counted as
 * dropped ("skipped after first drop"), so a HUNG insert (a lock, a slow database) costs one
 * bound per request, never one per event (reclaimStuck can emit 20). The state is on the
 * per-request sink only. One event is in flight at a time per request (each emit is awaited),
 * so an abandoned INSERT holds at most one connection per request: under the Neon HTTP driver
 * it holds none; under the local `pg` Pool (db-driver.js: max 10, statement_timeout 30 s) it
 * holds one pooled connection until the statement ends or the 30 s timeout cancels it, and the
 * breaker stops a request from abandoning a second one.
 */
async function emitQueueEvent(sql, kind, id, attempts, host, sink) {
  if (sink && sink.tripped) {
    sink.dropped += 1;
    sink.skipped = (sink.skipped || 0) + 1;
    sink.skippedReason = 'skipped after first drop';
    return;
  }
  const drop = (reason) => {
    if (!sink) return;
    sink.dropped += 1;
    sink.tripped = true;
    if (!sink.reason) sink.reason = reason;
  };
  let timer = null;
  try {
    const safeHost = host === 'gluecron' || host === 'github' ? host : null;
    const data = jsonbSafeStringify({ id: id === undefined ? null : id, attempts: attempts === undefined ? null : attempts });
    const write = Promise.resolve(sql`INSERT INTO control_events (kind, actor, host, data) VALUES (${kind}, 'system', ${safeHost}, ${data}::jsonb)`);
    const gone = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), EVENT_WAIT_MS); });
    const res = await Promise.race([write.then(() => 'written'), gone]);
    if (res === 'written' && sink) sink.written += 1;
    if (res === 'timeout') {
      write.catch(() => {}); // error-ok — the write was abandoned on purpose; a late failure has no caller
      drop('event write timed out');
      console.warn(`[scan-queue] event dropped (${kind}, job ${id}): not written within ${EVENT_WAIT_MS} ms`);
    }
  } catch (err) { // error-ok — the feed is best effort and must never reach the scan transition
    drop(err && err.message ? String(err.message).slice(0, 200) : 'event write failed');
    console.warn(`[scan-queue] event dropped (${kind}, job ${id}):`, err && err.message ? err.message : err);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Emit for a guarded write that landed; return the write's own outcome unchanged. */
async function afterWrite(sql, opts, kind, id, attempts, outcome) {
  if (opts && opts.emit === true && outcome && outcome.updated) await emitQueueEvent(sql, kind, id, attempts, undefined, opts.sink);
  return outcome;
}

/**
 * Enqueue a scan job. INSERT ... ON CONFLICT (event_id) DO NOTHING — the
 * caller-supplied eventId is the idempotency key, so a retried POST from
 * Gluecron never double-queues.
 *
 * Returns `{ duplicate: boolean, id: number | null }`. `duplicate: true`
 * means the insert was a no-op because an event with that id already
 * exists. `id` is the primary key of the inserted (or existing) row when
 * available; null if the database did not return a RETURNING row.
 *
 * @param {Object} opts
 * @param {string} opts.eventId
 * @param {string} opts.repository        "owner/name"
 * @param {string} opts.sha
 * @param {string|null} [opts.ref]
 * @param {number|null} [opts.pullRequestNumber]
 * @param {string|null} [opts.baseSha]      commit the change is compared against (push.before / PR base)
 * @param {'github'|'gluecron'|'api'} [opts.host]  source host (KNOWN_HOSTS); omitted → DEFAULT_HOST
 *                                          ('gluecron'); an unknown value THROWS
 * @param {string|null} [opts.triggeredBy]  who asked — e.g. "api_key:<id>"; stored verbatim
 *                                          (≤ 200 chars); omitted → null (unattributed)
 * @param {boolean} [opts.supersedes]    true only from the PR/push webhooks: this row may replace an older
 *                                          still-queued webhook head of the same PR/branch, and be replaced in turn.
 *                                          Estate sweep, onboarding and api rows never pass it.
 * @param {string|null} [opts.supersedesEventId]  the host named the earlier request this one replaces
 *                                          (Merjax `supersedes`): only the row with that event_id is superseded,
 *                                          and only when it is still queued, same repository and host, same PR or
 *                                          branch, at a different sha. Needs `supersedes: true`.
 * @param {object|null} [opts.metadata]     producer payload, stored as JSONB; omitted → null
 * @param {Function} opts.sql
 * @returns {Promise<{duplicate: boolean, id: number|null, superseded: number, supersededIds: number[]}>}
 */
async function enqueueScan({
  eventId, repository, sha, ref = null, pullRequestNumber = null, baseSha = null, host = DEFAULT_HOST,
  triggeredBy = null, metadata = null, diffFiles = null, diffFilesTruncated = false, supersedes = false,
  supersedesEventId = null, dailyQuota = null, shardCount = null, checkPaused = false, emit = false,
  notify = undefined, sink = undefined, env = process.env, sql,
}) {
  if (!sql || typeof sql !== 'function') throw new Error('enqueueScan: sql tagged-template is required');
  if (!eventId) throw new Error('enqueueScan: eventId is required');
  if (!repository) throw new Error('enqueueScan: repository is required');
  if (!sha) throw new Error('enqueueScan: sha is required');

  const prNum = pullRequestNumber === null || pullRequestNumber === undefined ? null : Number(pullRequestNumber);
  const safeHost = normalizeHost(host);
  const safeBase = typeof baseSha === 'string' && /^[0-9a-f]{40}$/i.test(baseSha) ? baseSha : null;

  let safeTriggeredBy = null;
  if (triggeredBy !== null && triggeredBy !== undefined) {
    if (typeof triggeredBy !== 'string' || !triggeredBy.trim()) throw new Error('enqueueScan: triggeredBy must be a non-empty string when supplied');
    if (triggeredBy.length > TRIGGERED_BY_MAX_LEN) throw new Error(`enqueueScan: triggeredBy exceeds ${TRIGGERED_BY_MAX_LEN} chars`);
    safeTriggeredBy = triggeredBy;
  }

  let metaObj = null;
  if (metadata !== null && metadata !== undefined) {
    if (typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('enqueueScan: metadata must be a plain object when supplied');
    metaObj = { ...metadata };
  }
  if (supersedes === true && SUPERSEDING_HOSTS.includes(safeHost)) metaObj = { ...(metaObj || {}), supersedable: true };
  metaObj = applyDiffFilesMetadata(metaObj, diffFiles, { truncated: diffFilesTruncated === true });
  const shardCfg = resolveQueueShardCount({ shardCount, env });
  if (shardCfg.configured && !shardCfg.ok) throw new Error(`enqueueScan: invalid shard count (${shardCfg.reason})`);
  let shardKey = null;
  if (shardCfg.configured) {
    const shard = assignTenantShard(repository, { shardCount: shardCfg.shardCount });
    if (shard.status !== 'ok') throw new Error(`enqueueScan: unable to assign tenant shard (${shard.reason})`);
    shardKey = shard.shardId;
    metaObj = { ...(metaObj || {}), shardKey: shard.shardId, shardCount: shard.shardCount };
  }
  const metadataJson = metaObj === null ? null : jsonbSafeStringify(metaObj);
  const quotaCfg = resolveTenantDailyQuota({ dailyQuota, env });
  if (quotaCfg.enforced) {
    const quota = await checkTenantQueueQuota(sql, { repository, dailyLimit: quotaCfg.dailyLimit, host: safeHost });
    if (!quota.allowed) return { duplicate: false, id: null, superseded: 0, supersededIds: [], notChecked: true, quota };
  }

  // NO host notice is sent for a superseded head, on purpose. Merjax's GateTest hook
  // (src/routes/hooks.ts, gate-check-display.ts gateTestCallbackRead) accepts only
  // passed/success, pending (blocks, held), error (blocks and auto re-requests: on a
  // dead head that is a re-ask loop) and anything else stored as failed; there is no
  // neutral value. Merjax already asked for the newer head, and re-requests this one
  // with a new event_id if it goes live again. The event_id is never
  // freed or renamed: a redelivery of a superseded event stays a duplicate, so it can
  // never supersede the live head. If Merjax adds a `superseded` status, send it from here. On GitHub the
  // enqueue-time `pending` is fire-and-forget and not tracked, so we cannot know one
  // exists; a stale pending on a sha that is no longer the PR head is harmless.
  // The supersede is recorded in our own row only (not_checked, reason superseded),
  // which /scan/status shows. Never a PR comment.
  // A newer head for the same PR (or, with no PR, the same branch) on a
  // repository host replaces the older head still waiting: one statement, so the
  // insert and the supersede land together or not at all. Running rows are never
  // touched (status = 'queued' only), `api` rows are paid one-off scans and never
  // superseded, and the same sha is a re-run, not a newer head.
  const supersede = supersedes === true && SUPERSEDING_HOSTS.includes(safeHost);
  if (supersedesEventId !== null && supersedesEventId !== undefined
    && (typeof supersedesEventId !== 'string' || !supersedesEventId || supersedesEventId.length > SUPERSEDES_MAX_LEN)) {
    throw new Error(`enqueueScan: supersedesEventId must be a non-empty string of at most ${SUPERSEDES_MAX_LEN} chars when supplied`);
  }
  const namedTarget = typeof supersedesEventId === 'string' ? supersedesEventId : null;
  const supersededJson = jsonbSafeStringify({ notChecked: true, reason: 'superseded', supersededBy: sha, findings: [] });
  const rows = await (shardKey !== null
    ? sql`
      WITH ins AS (
        INSERT INTO scan_queue (event_id, repository, sha, ref, pull_request_number, host, base_sha, status, attempts, next_run_at, triggered_by, metadata, shard_key)
        VALUES (${eventId}, ${repository}, ${sha}, ${ref}, ${prNum}, ${safeHost}, ${safeBase}, 'queued', 0, NOW(), ${safeTriggeredBy}, ${metadataJson}::jsonb, ${shardKey}::smallint)
        ON CONFLICT (event_id) DO NOTHING RETURNING id
      ), sup AS (
        UPDATE scan_queue q SET status = 'not_checked', result_json = ${supersededJson}::jsonb, completed_at = NOW(), last_error = 'superseded by ' || ${sha}::text, metadata = COALESCE(q.metadata, '{}'::jsonb) || jsonb_build_object('supersededBy', ${sha}::text)
        WHERE ${supersede}::boolean AND EXISTS (SELECT 1 FROM ins) AND q.status = 'queued' AND q.host = ${safeHost} AND q.metadata->>'supersedable' = 'true' AND lower(q.repository) = lower(${repository}) AND q.sha <> ${sha} AND (${namedTarget}::text IS NULL OR q.event_id = ${namedTarget}::text)
          AND ((${prNum}::int IS NOT NULL AND q.pull_request_number = ${prNum}::int) OR (${prNum}::int IS NULL AND ${ref}::text IS NOT NULL AND q.pull_request_number IS NULL AND q.ref = ${ref}::text))
        RETURNING q.id
      )
      SELECT ins.id AS id, (SELECT COUNT(*)::int FROM sup) AS superseded, (SELECT COALESCE(json_agg(sup.id), '[]'::json) FROM sup) AS superseded_ids FROM ins`
    : sql`
      WITH ins AS (
        INSERT INTO scan_queue (event_id, repository, sha, ref, pull_request_number, host, base_sha, status, attempts, next_run_at, triggered_by, metadata)
        VALUES (${eventId}, ${repository}, ${sha}, ${ref}, ${prNum}, ${safeHost}, ${safeBase}, 'queued', 0, NOW(), ${safeTriggeredBy}, ${metadataJson}::jsonb)
        ON CONFLICT (event_id) DO NOTHING RETURNING id
      ), sup AS (
        UPDATE scan_queue q SET status = 'not_checked', result_json = ${supersededJson}::jsonb, completed_at = NOW(), last_error = 'superseded by ' || ${sha}::text, metadata = COALESCE(q.metadata, '{}'::jsonb) || jsonb_build_object('supersededBy', ${sha}::text)
        WHERE ${supersede}::boolean AND EXISTS (SELECT 1 FROM ins) AND q.status = 'queued' AND q.host = ${safeHost} AND q.metadata->>'supersedable' = 'true' AND lower(q.repository) = lower(${repository}) AND q.sha <> ${sha} AND (${namedTarget}::text IS NULL OR q.event_id = ${namedTarget}::text)
          AND ((${prNum}::int IS NOT NULL AND q.pull_request_number = ${prNum}::int) OR (${prNum}::int IS NULL AND ${ref}::text IS NOT NULL AND q.pull_request_number IS NULL AND q.ref = ${ref}::text))
        RETURNING q.id
      )
      SELECT ins.id AS id, (SELECT COUNT(*)::int FROM sup) AS superseded, (SELECT COALESCE(json_agg(sup.id), '[]'::json) FROM sup) AS superseded_ids FROM ins`);

  if (Array.isArray(rows) && rows.length > 0) {
    const supersededIds = parseIdList(rows[0].superseded_ids);
    if (emit === true) {
      await emitQueueEvent(sql, QUEUE_EVENT_KINDS.enqueued, rows[0].id ?? null, 0, safeHost, sink);
      // A superseded head is a terminal transition too (not_checked): it reaches the feed like any other.
      for (const sid of supersededIds) await emitQueueEvent(sql, QUEUE_EVENT_KINDS.notChecked, sid, undefined, safeHost, sink);
    }
    const base = { duplicate: false, id: rows[0].id ?? null, superseded: Number(rows[0].superseded) || 0, supersededIds };
    // off-by-default: 2026-12-13 GT-F.120 PG LISTEN/NOTIFY wake-up; see docs/ops/FEATURE-SWITCHES.md
    const shouldNotify = notify === true || (notify && typeof notify === 'object') || (notify !== false && env && env.GATETEST_SCAN_QUEUE_NOTIFY === '1');
    if (shouldNotify) {
      const nRes = await notifyScanQueueReady({ id: base.id, host: safeHost, ...(shardKey !== null ? { shardKey } : {}) }, { ...(notify && typeof notify === 'object' ? notify : {}), sql: (notify && notify.sql) || sql });
      base.notified = nRes.notified; if (!nRes.notified && nRes.reason) base.notifyReason = nRes.reason;
    }
    if (checkPaused === true) {
      const pauseState = await readScanQueuePauseState(sql);
      return { ...base, queuePaused: Boolean(pauseState.paused), pauseState };
    }
    return base;
  }
  // ON CONFLICT fired — no row returned, the event was already queued.
  return { duplicate: true, id: null, superseded: 0, supersededIds: [] };
}

/** The superseded ids as a list of numbers, whether the driver hands json_agg back parsed or as text. */
function parseIdList(v) {
  let list = v;
  if (typeof v === 'string') { try { list = JSON.parse(v); } catch { list = []; } } // error-ok — an unreadable list means no ids to report, never a failed enqueue
  return Array.isArray(list) ? list.map(Number).filter((n) => Number.isFinite(n)) : [];
}

/**
 * Atomically claim the next ready job AND a free capacity slot for it —
 * ONE statement, so "room under the cap" and "the job is mine" are decided
 * together (see the SCAN_CONCURRENCY block above for why a count cannot be).
 *
 *   cfg    the cap and thresholds, bound once
 *   slot   lock one free slot: slot <= N, FOR UPDATE SKIP LOCKED, lowest first.
 *          "Free" is either: never taken; or not heartbeated for
 *          SLOT_STALE_SECONDS (its worker is gone — a deploy, a crash — so a
 *          lost release or an orphaned scan can never shrink capacity for
 *          good). Nothing is claimed while a live slot numbered above N is
 *          still held (N was lowered).
 *   next   lock the oldest due job, only if a slot was found
 *   claimed  status='running', attempts + 1 (the claim token), started_at
 *   taken    point the slot at that job and attempt
 *
 * Two concurrent statements cannot take one slot: the second finds it locked
 * (skipped) or, if the first has already committed, re-checks it against the
 * new row and finds it taken. N statements can therefore hold at most N slots
 * and start at most N jobs, whatever snapshot each read.
 *
 * Never claims a row whose `attempts` already reached MAX_ATTEMPTS — defence
 * in depth behind reclaimStuck, which dead-letters such a row instead of
 * requeueing it. (Claiming it would run it a sixth time.)
 *
 * Outcomes:
 *   { job }                           a job was claimed
 *   { job: null, deferred: 'concurrency-cap' }
 *                                     due work exists but every slot is taken
 *                                     — NOT idle; the caller must say so
 *   { job: null }                     nothing due (idle)
 *
 * Self-healing: if scan_slots does not exist yet, or holds fewer than N slot
 * rows (an ensure that failed), the slots are created and the claim retried
 * once, so a failed migration can neither stop the queue nor leave it at zero
 * capacity behind a "concurrency-cap" report.
 *
 * @param {Function} sql
 * @param {{concurrency?:number, env?:object}} [opts]
 * @returns {Promise<{job: null | object, deferred: null | 'concurrency-cap', concurrency: number}>}
 */
async function claimNextJobOutcome(sql, opts = {}) {
  if (!sql || typeof sql !== 'function') throw new Error('claimNextJob: sql tagged-template is required');
  const concurrency = resolveConcurrency(opts, 'claimNextJob');
  const ownerCap = resolveOwnerCap(opts, concurrency);
  if (isQueuePausedByEnv(opts.env)) return buildPausedOutcome(concurrency);
  // A missing scan_slots table is the baseline's to create (ADR-003): the error propagates.
  const rows = await runSlotClaim(sql, concurrency, ownerCap);
  let outcome = interpretClaim(rows);
  if (outcome.deferred === DEFERRED_CONCURRENCY_CAP && outcome.slots < concurrency) {
    await ensureScanSlots(sql, { concurrency });
    outcome = interpretClaim(await runSlotClaim(sql, concurrency, ownerCap));
  }
  if (outcome.job && opts.emit === true) await emitQueueEvent(sql, QUEUE_EVENT_KINDS.claimed, outcome.job.id, outcome.job.attempts, outcome.job.host, opts.sink);
  if (outcome.notChecked) return { job: null, deferred: outcome.deferred, notChecked: true, reason: outcome.reason, concurrency };
  return { job: outcome.job, deferred: outcome.deferred, concurrency };
}

/** Legacy contract: the claimed job, or null (idle OR deferred — use claimNextJobOutcome to tell them apart). */
async function claimNextJob(sql, opts = {}) { return (await claimNextJobOutcome(sql, opts)).job; }

function interpretClaim(rows) {
  const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  if (!row) return { job: null, deferred: null, slots: 0 };
  if (row.outcome === 'paused') return { job: null, deferred: DEFERRED_PAUSED, notChecked: true, reason: QUEUE_PAUSED_REASON, slots: 0 };
  if (row.outcome === 'at-cap') return { job: null, deferred: DEFERRED_CONCURRENCY_CAP, slots: Number(row.slots) || 0 };
  // eslint-disable-next-line no-unused-vars
  const { outcome, slots, ...job } = row;
  return { job, deferred: null, slots: 0 };
}

/** The most running scans one owner may hold while another owner is waiting: ceil(N / OWNER_CAP_DIVISOR). */
function ownerCapFor(concurrency) { return Math.max(1, Math.ceil(concurrency / OWNER_CAP_DIVISOR)); }

function resolveOwnerCap(opts, concurrency) {
  if (opts && opts.perOwnerCap !== undefined && opts.perOwnerCap !== null) {
    const cap = opts.perOwnerCap;
    if (!Number.isInteger(cap) || cap < MIN_PER_OWNER_CAP || cap > MAX_PER_OWNER_CAP) {
      throw new RangeError(`claimNextJob: perOwnerCap must be an integer from ${MIN_PER_OWNER_CAP} to ${MAX_PER_OWNER_CAP}`);
    }
    return cap;
  }
  return ownerCapFor(concurrency);
}

/* Cover key (pr_rows + cand) hashes PR-bearing rows in O(rows); owner_recency enforces GT-F.122 round-robin fairness. */
function runSlotClaim(sql, concurrency, ownerCap = ownerCapFor(concurrency)) {
  return sql`
    WITH cfg AS (
      SELECT ${concurrency}::int AS n,
             ${SLOT_STALE_SECONDS}::int AS stale_s,
             ${MAX_ATTEMPTS}::int AS max_attempts,
             ${MERGE_GATE_REASON}::text AS first_reason,
             ${REREQUEST_REASON}::text AS second_reason,
             ${PRIORITY_STARVE_MINUTES}::int AS starve_m,
             ${ownerCap}::int AS owner_cap,
             ${JOIN_HOSTS_JSON}::jsonb AS join_hosts,
             ${JOIN_IGNORED_JSON}::jsonb AS join_ignored,
             ${COVER_IGNORED_JSON}::jsonb AS cover_ignored
    ), paused AS (
      SELECT EXISTS (
        SELECT 1 FROM medic_controls
        WHERE key = 'scan_queue_paused'
          AND lower(btrim(value)) IN ('1', 'true', 'on', 'paused', 'yes')
      ) AS is_paused
    ), slot AS (
      SELECT s.slot FROM scan_slots s, cfg
      WHERE s.slot <= cfg.n
        AND NOT (SELECT is_paused FROM paused)
        AND (s.job_id IS NULL
             OR s.claimed_at < NOW() - make_interval(secs => cfg.stale_s))
        AND NOT EXISTS (
          SELECT 1 FROM scan_slots o
          WHERE o.slot > cfg.n AND o.job_id IS NOT NULL
            AND o.claimed_at >= NOW() - make_interval(secs => cfg.stale_s))
      ORDER BY s.slot
      FOR UPDATE OF s SKIP LOCKED
      LIMIT 1
    ), busy AS (
      SELECT host, lower(split_part(repository, '/', 1)) AS owner, COUNT(*)::int AS n
      FROM scan_queue WHERE status = 'running' GROUP BY 1, 2
    ), pr_rows AS MATERIALIZED (
      SELECT (lower(p.repository) || '|' || p.sha || '|' || COALESCE(p.ref, '') || '|' || COALESCE(p.triggered_by, '') || '|' || (COALESCE(p.metadata, '{}'::jsonb) - ARRAY(SELECT jsonb_array_elements_text(cfg.cover_ignored)))::text) AS k
      FROM scan_queue p, cfg
      WHERE p.host = 'github' AND p.status IN ('queued', 'running') AND p.pull_request_number IS NOT NULL
        AND p.attempts < cfg.max_attempts AND p.metadata->>'supersedable' = 'true'
    ), recent AS MATERIALIZED (
      SELECT q.host, lower(split_part(q.repository, '/', 1)) AS owner, q.started_at,
             COALESCE(q.metadata->>'reason' IN (cfg.first_reason, cfg.second_reason), false) AS prio
      FROM scan_queue q, cfg
      WHERE q.started_at IS NOT NULL
      ORDER BY q.started_at DESC
      LIMIT ${FAIRNESS_EVERY - 1}::int
    ), owner_recency AS (
      SELECT host, owner, MAX(started_at) AS last_started_at
      FROM recent GROUP BY 1, 2
    ), fair AS (
      SELECT (COUNT(*) = ${FAIRNESS_EVERY - 1}::int AND COALESCE(bool_and(prio), false)) AS turn FROM recent
    ), cand AS (
      SELECT scan_queue.id,
             scan_queue.next_run_at AS c_next,
             CASE WHEN scan_queue.metadata->>'reason' = 'install' /* = INSTALL_REASON; literal keeps cfg binds unchanged */ THEN -2 WHEN scan_queue.metadata->>'reason' IN (cfg.first_reason, cfg.second_reason) THEN 0
                  WHEN scan_queue.next_run_at <= NOW() - make_interval(mins => cfg.starve_m)
                  THEN (CASE WHEN (SELECT turn FROM fair) THEN -1 ELSE 1 END)
                  ELSE 2 END AS bucket,
             COALESCE(b.n, 0) AS owner_running,
             o.last_started_at AS owner_last_started,
             bool_or(COALESCE(b.n, 0) < cfg.owner_cap) OVER () AS any_free
      FROM scan_queue CROSS JOIN cfg
      LEFT JOIN busy b ON b.host = scan_queue.host AND b.owner = lower(split_part(scan_queue.repository, '/', 1))
      LEFT JOIN owner_recency o ON o.host = scan_queue.host AND o.owner = lower(split_part(scan_queue.repository, '/', 1))
      WHERE EXISTS (SELECT 1 FROM slot)
        AND status = 'queued' AND next_run_at <= NOW()
        AND attempts < cfg.max_attempts
        AND NOT EXISTS (
          SELECT 1 FROM scan_queue r
          WHERE r.status = 'running' AND r.id <> scan_queue.id
            AND r.host = scan_queue.host
            AND r.host IN (SELECT jsonb_array_elements_text(cfg.join_hosts))
            AND lower(r.repository) = lower(scan_queue.repository) AND r.sha = scan_queue.sha
            AND r.ref IS NOT DISTINCT FROM scan_queue.ref AND r.base_sha IS NOT DISTINCT FROM scan_queue.base_sha
            AND r.triggered_by IS NOT DISTINCT FROM scan_queue.triggered_by
            AND (r.host <> 'github' OR r.pull_request_number IS NOT DISTINCT FROM scan_queue.pull_request_number)
            AND (r.metadata->>'supersedable' = 'true' OR r.metadata->>'reason' IS NOT NULL)
            AND (scan_queue.metadata->>'supersedable' = 'true' OR scan_queue.metadata->>'reason' IS NOT NULL)
            AND (COALESCE(r.metadata, '{}'::jsonb) - ARRAY(SELECT jsonb_array_elements_text(cfg.join_ignored)))
                = (COALESCE(scan_queue.metadata, '{}'::jsonb) - ARRAY(SELECT jsonb_array_elements_text(cfg.join_ignored))))
        AND NOT (scan_queue.host = 'github' AND scan_queue.pull_request_number IS NULL
                 AND scan_queue.metadata->>'supersedable' = 'true'
                 AND scan_queue.ref IS DISTINCT FROM ('refs/heads/' || (scan_queue.metadata->>'defaultBranch'))
                 AND (lower(scan_queue.repository) || '|' || scan_queue.sha || '|' || COALESCE(scan_queue.ref, '') || '|' || COALESCE(scan_queue.triggered_by, '') || '|' || (COALESCE(scan_queue.metadata, '{}'::jsonb) - ARRAY(SELECT jsonb_array_elements_text(cfg.cover_ignored)))::text) IN (SELECT pr.k FROM pr_rows pr))
    ), win AS (
      SELECT cand.id, cand.bucket, cand.owner_running, cand.owner_last_started, cand.c_next
      FROM cand, cfg
      WHERE cand.owner_running < cfg.owner_cap OR NOT cand.any_free
      ORDER BY cand.bucket, cand.owner_running, cand.owner_last_started ASC NULLS FIRST, cand.c_next, cand.id
      LIMIT ${CLAIM_WINDOW}::int
    ), next AS (
      SELECT q.id FROM scan_queue q
      JOIN win ON win.id = q.id
      WHERE q.status = 'queued'
      ORDER BY win.bucket, win.owner_running, win.owner_last_started ASC NULLS FIRST, q.next_run_at ASC, q.id ASC
      FOR UPDATE OF q SKIP LOCKED
      LIMIT 1
    ), claimed AS (
      UPDATE scan_queue q
      SET status = 'running',
          attempts = q.attempts + 1,
          started_at = NOW()
      FROM next
      WHERE q.id = next.id
      RETURNING q.id, q.event_id, q.repository, q.sha, q.ref,
                q.pull_request_number, q.host, q.attempts, q.base_sha,
                q.triggered_by, q.metadata, q.created_at
    ), taken AS (
      UPDATE scan_slots s
      SET job_id = claimed.id, attempts = claimed.attempts, claimed_at = NOW()
      FROM slot, claimed
      WHERE s.slot = slot.slot
      RETURNING s.slot
    )
    SELECT 'claimed' AS outcome, c.id, c.event_id, c.repository, c.sha, c.ref,
           c.pull_request_number, c.host, c.attempts, c.base_sha,
           c.triggered_by, c.metadata, c.created_at, NULL::int AS slots
    FROM claimed c
    UNION ALL
    SELECT 'paused', NULL::bigint, NULL::text, NULL::text, NULL::text, NULL::text,
           NULL::int, NULL::text, NULL::int, NULL::text, NULL::text, NULL::jsonb, NULL::timestamptz,
           NULL::int
    WHERE (SELECT is_paused FROM paused)
    UNION ALL
    SELECT 'at-cap', NULL::bigint, NULL::text, NULL::text, NULL::text, NULL::text,
           NULL::int, NULL::text, NULL::int, NULL::text, NULL::text, NULL::jsonb, NULL::timestamptz,
           (SELECT COUNT(*)::int FROM scan_slots z WHERE z.slot <= (SELECT n FROM cfg))
    WHERE NOT EXISTS (SELECT 1 FROM slot)
      AND EXISTS (
        SELECT 1 FROM scan_queue d
        WHERE d.status = 'queued' AND d.next_run_at <= NOW()
          AND d.attempts < (SELECT max_attempts FROM cfg))
      AND NOT (SELECT is_paused FROM paused)
  `;
}

/**
 * Read one queue row by its idempotency key — the record /api/v1/scans/:id
 * returns. Carries the attribution columns (host, triggered_by, metadata)
 * alongside status and result so the caller can both check ownership and
 * report progress. Null when no row has that eventId.
 *
 * @param {string} eventId
 * @param {Function} sql
 * @returns {Promise<null | {id:number, event_id:string, repository:string, sha:string, ref:string|null,
 *   pull_request_number:number|null, host:string, triggered_by:string|null, metadata:object|null,
 *   status:string, attempts:number, last_error:string|null, result_json:object|null,
 *   created_at:string, started_at:string|null, completed_at:string|null, run_ms:number|null}>}
 */
async function getScanByEventId(eventId, sql) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('getScanByEventId: sql tagged-template is required');
  }
  if (!eventId || typeof eventId !== 'string') {
    throw new Error('getScanByEventId: eventId is required');
  }
  const rows = await sql`
    SELECT id, event_id, repository, sha, ref, pull_request_number, host,
           triggered_by, metadata, status, attempts, last_error, result_json,
           created_at, started_at, completed_at
    FROM scan_queue
    WHERE event_id = ${eventId}
    LIMIT 1
  `;
  return Array.isArray(rows) && rows.length > 0 ? withRunMs(rows[0]) : null;
}

/**
 * One row by primary key (same columns as getScanByEventId). The resend path follows a silent
 * row's `metadata.callback.via` to the row whose callback answered its group (KI 163).
 * @param {number} id
 * @param {Function} sql
 */
async function getScanById(id, sql) {
  if (!sql || typeof sql !== 'function') throw new Error('getScanById: sql tagged-template is required');
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  const rows = await sql`
    SELECT id, event_id, repository, sha, ref, pull_request_number, host,
           triggered_by, metadata, status, attempts, last_error, result_json,
           created_at, started_at, completed_at
    FROM scan_queue
    WHERE id = ${n}
    LIMIT 1
  `;
  return Array.isArray(rows) && rows.length > 0 ? withRunMs(rows[0]) : null;
}

/**
 * Mark a row that got NO callback of its own as answered by another row's callback
 * (`metadata.callback = { via: <chosen row id> }`). It carries no delivery state and no resend
 * counter: both live on the chosen row only, so a group re-sends at most MAX_RESENDS times
 * however many members are redelivered (KI 163).
 * @param {number} id
 * @param {number} viaId
 * @param {Function} sql
 */
async function recordCallbackVia(id, viaId, sql) {
  if (!sql || typeof sql !== 'function') throw new Error('recordCallbackVia: sql tagged-template is required');
  if (id === null || id === undefined) throw new Error('recordCallbackVia: id is required');
  const via = Number(viaId);
  if (!Number.isSafeInteger(via) || via <= 0) throw new Error('recordCallbackVia: viaId must be a row id');
  const json = jsonbSafeStringify({ via, at: new Date().toISOString() });
  await sql`
    UPDATE scan_queue
    SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('callback', ${json}::jsonb)
    WHERE id = ${id}
  `;
}

/** The outcomes a scan row's `metadata.callback` can carry. ONE definition (Doctrine #4). */
const CALLBACK_OUTCOMES = Object.freeze(['delivered', 'failed', 'not_sent', 'not_checked']);
// `state` is the legacy key the duplicate-event re-send reads (`undelivered` means re-sendable).
const LEGACY_STATE = Object.freeze({ delivered: 'delivered', failed: 'undelivered', not_sent: 'not_sent', not_checked: 'not_checked' });
const LEGACY_OUTCOME = Object.freeze({ delivered: 'delivered', not_sent: 'not_sent', not_checked: 'not_checked' });

/** Bounded callback record: { outcome, state, status, resends, at, ms?, reason?, channels?, errorResult? }. */
function buildCallbackRecord(delivery) {
  const d = delivery && typeof delivery === 'object' ? delivery : {};
  const raw = d.outcome || d.state;
  const outcome = CALLBACK_OUTCOMES.includes(raw) ? raw : (LEGACY_OUTCOME[raw] || 'failed');
  const record = { outcome, state: LEGACY_STATE[outcome], status: Number(d.status) || 0, resends: Number(d.resends) || 0, at: new Date().toISOString() };
  const ms = Number(d.ms);
  if (Number.isFinite(ms) && ms >= 0) record.ms = Math.round(ms);
  if (typeof d.reason === 'string' && /^[a-z0-9_-]{1,40}$/.test(d.reason)) record.reason = d.reason;
  const channels = sanitizeCallbackChannels(d.channels);
  if (channels) record.channels = channels;
  if (outcome !== 'delivered' && d.errorResult && typeof d.errorResult === 'object') record.errorResult = sanitizeErrorScanResult(d.errorResult);
  return record;
}

/**
 * Record what happened to the verdict callback in the row's metadata
 * (`metadata.callback`): no new column, no migration. Written for every attempt,
 * delivered or not, so "the host says it never got a verdict" is answerable from
 * the row (KI 196). The duplicate push path reads `state` to re-send a verdict
 * the host never received; only `undelivered` is re-sendable.
 *
 * @param {number} id
 * @param {{outcome?:'delivered'|'failed'|'not_sent'|'not_checked', state?:string, status?:number, ms?:number, reason?:string, resends?:number}} delivery
 * @param {Function} sql
 */
async function recordCallbackDelivery(id, delivery, sql) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('recordCallbackDelivery: sql tagged-template is required');
  }
  if (id === null || id === undefined) throw new Error('recordCallbackDelivery: id is required');
  const json = jsonbSafeStringify(buildCallbackRecord(delivery));
  await sql`
    UPDATE scan_queue
    SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('callback', ${json}::jsonb)
    WHERE id = ${id}
  `;
}

/**
 * Map an internal scan_queue `status` to the four-state public API status
 * that GET /api/v1/scans/:id returns. ONE definition (Doctrine #4) so the
 * route never grows a second copy of this table that can drift from the
 * lifecycle above. 'not_checked' is its own public state, never folded into
 * 'completed' (which would read as "scanned, found nothing") or dropped to
 * the 'queued' fallback (which would look eternally pending).
 *
 * @param {string} internalStatus
 * @returns {'queued'|'running'|'completed'|'not_checked'|'failed'}
 */
const PUBLIC_STATUS_MAP = Object.freeze({
  pending: 'queued',
  queued: 'queued',
  running: 'running',
  in_progress: 'running',
  failed: 'running', // queue 'failed' means "will retry" — still in flight to the caller
  done: 'completed',
  completed: 'completed',
  succeeded: 'completed',
  not_checked: 'not_checked',
  dead: 'failed',
  error: 'failed',
});

function publicStatusFor(internalStatus) {
  const key = String(internalStatus || 'queued').toLowerCase();
  return PUBLIC_STATUS_MAP[key] || 'queued';
}

/**
 * The claim token a worker holds for the row it claimed: `attempts`, as
 * returned by claimNextJob. claimNextJob increments it on every claim and
 * nothing else ever writes it, so (id, attempts) names exactly one run of
 * one row — a reclaimed-then-reclaimed row hands the second worker a larger
 * number than the first worker holds. (`started_at` is not used: the claim
 * does not return it, and a timestamptz that round-trips through a JS Date
 * loses its microseconds, so an equality guard on it would call every
 * current run stale.)
 *
 * A write that carries a claim only lands while the row is still `running`
 * under THAT attempt. Without it, a worker whose row was reclaimed
 * (reclaimStuck) and re-claimed could still finish and overwrite the newer
 * run's state — mark it done mid-flight, or mark it failed and requeue it.
 *
 * @param {{attempts:number}|null|undefined} claim
 * @param {string} op  caller name, for the error
 * @returns {number|null} attempts, or null when no claim was given (legacy,
 *   unguarded write). A claim that is present but malformed THROWS: silently
 *   dropping to an unguarded write would reopen the overwrite this prevents.
 */
function claimAttempts(claim, op) {
  if (claim === null || claim === undefined) return null;
  const n = claim.attempts;
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${op}: claim.attempts must be a positive integer`);
  }
  return n;
}

/**
 * Report what a guarded write did. A write that matched no row is a STALE
 * run (its claim was superseded) and is returned and logged — never a silent
 * success (Doctrine #1). Logs the job id and token, never the result.
 *
 * @returns {{updated:boolean, stale:boolean}}
 */
function writeOutcome(rows, id, attempts, op) {
  if (attempts === null) return { updated: true, stale: false };
  if (Array.isArray(rows) && rows.length > 0) return { updated: true, stale: false };
  console.warn(`[scan-queue] ${op}: stale write ignored (job ${id}, claim attempts=${attempts}) — the row was reclaimed or finished by a newer run`);
  return { updated: false, stale: true };
}

/**
 * Refresh the capacity slot a running scan holds: `claimed_at = NOW()` for the
 * slot whose job_id AND attempts are this run's (id + claim token). A worker
 * that no longer holds its slot — it went stale and was taken over, or the
 * job was released/reclaimed — touches nothing, so a late beat can never
 * extend somebody else's hold.
 *
 * Never throws for a database failure: a missed beat is logged and reported as
 * `false` (three in a row and the slot is legitimately given away), and must
 * never fail the scan it is only there to protect.
 *
 * @param {Function} sql
 * @param {{attempts:number}} claim  the claim token (claimOf(job))
 * @param {number|string} id         the claimed job's id
 * @returns {Promise<boolean>} true when the slot was refreshed
 */
async function heartbeatSlot(sql, claim, id) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('heartbeatSlot: sql tagged-template is required');
  }
  if (id === null || id === undefined) {
    throw new Error('heartbeatSlot: id is required');
  }
  const attempts = claimAttempts(claim, 'heartbeatSlot');
  if (attempts === null) throw new Error('heartbeatSlot: a claim is required');
  try {
    const rows = await sql`
      UPDATE scan_slots
      SET claimed_at = NOW()
      WHERE job_id = ${id} AND attempts = ${attempts}::int
      RETURNING slot
    `;
    return Array.isArray(rows) && rows.length > 0;
  } catch (err) { // error-ok — a missed beat must never fail the scan; it is reported as false and logged
    console.warn(`[scan-queue] heartbeatSlot: job ${id} (claim attempts=${attempts}) failed:`, err && err.message ? err.message : err);
    return false;
  }
}

/**
 * The claim token for a row claimNextJob returned — what a worker passes to
 * markDone / markFailed / markNotChecked as `{ claim }`. One definition so the
 * worker never rebuilds the token by hand.
 *
 * @param {{attempts:number}} job
 * @returns {{attempts:number}}
 */
function claimOf(job) {
  return { attempts: job && job.attempts };
}

/**
 * Mark a job as successfully done. Stores the result JSON payload and
 * stamps completed_at.
 *
 * @param {number} id
 * @param {object} resultJson
 * @param {Function} sql
 * @param {{claim?: {attempts:number}, coalesce?: boolean, host?: string}} [opts]  the claimed row's token; with
 *   it the write only lands while the row is still `running` under that attempt. `coalesce` + a
 *   webhook `host` also finishes every still-queued twin (same host, lower(repository), sha, ref,
 *   base_sha, triggered_by, PR on github, and equal metadata apart from per-request keys; both rows
 *   webhook-supersedable) with this result, in the same statement, and returns them as `twins`.
 * @returns {Promise<{updated:boolean, stale:boolean, twins:object[]}>}
 */
async function markDone(id, resultJson, sql, opts = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('markDone: sql tagged-template is required');
  }
  if (id === null || id === undefined) {
    throw new Error('markDone: id is required');
  }
  const attempts = claimAttempts(opts && opts.claim, 'markDone');
  // jsonb refuses a NUL or an unpaired surrogate (22P05): the text is made storable here, once.
  const json = jsonbSafeStringify(resultJson || {});
  const coalesce = Boolean(opts && opts.coalesce) && SUPERSEDING_HOSTS.includes(opts.host);
  if (!coalesce) {
    const rows = await sql`
      WITH moved AS (
        UPDATE scan_queue
        SET status = 'done',
            result_json = ${json}::jsonb,
            completed_at = NOW(), metadata = CASE WHEN metadata->>'reason' = ${INSTALL_REASON}::text THEN COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(${INSTALL_FIRST_VERDICT_KEY}::text, to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ELSE metadata END,
            last_error = NULL
        WHERE (${attempts}::int IS NULL OR (status = 'running' AND attempts = ${attempts}::int))
          AND id = ${id}
        RETURNING id, attempts
      ), released AS (
        UPDATE scan_slots s
        SET job_id = NULL, attempts = NULL, claimed_at = NULL
        FROM moved
        WHERE s.job_id = moved.id AND s.attempts = moved.attempts
      )
      SELECT id FROM moved
    `;
    return afterWrite(sql, opts, QUEUE_EVENT_KINDS.done, id, attempts, writeOutcome(rows, id, attempts, 'markDone'));
  }
  const rows = await sql`
    WITH moved AS (
      UPDATE scan_queue
      SET status = 'done',
          result_json = ${json}::jsonb,
          completed_at = NOW(), metadata = CASE WHEN metadata->>'reason' = ${INSTALL_REASON}::text THEN COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(${INSTALL_FIRST_VERDICT_KEY}::text, to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ELSE metadata END,
          last_error = NULL
      WHERE (${attempts}::int IS NULL OR (status = 'running' AND attempts = ${attempts}::int))
        AND id = ${id}
      RETURNING id, attempts, host, repository, sha, ref, base_sha, pull_request_number, triggered_by, metadata
    ), released AS (
      UPDATE scan_slots s
      SET job_id = NULL, attempts = NULL, claimed_at = NULL
      FROM moved
      WHERE s.job_id = moved.id AND s.attempts = moved.attempts
    ), cand AS (
      SELECT t.id, m.id AS from_id
      FROM scan_queue t, moved m
      WHERE ${coalesce}::boolean
        AND t.status = 'queued' AND t.id <> m.id
        AND t.host = m.host AND lower(t.repository) = lower(m.repository) AND t.sha = m.sha
        AND t.ref IS NOT DISTINCT FROM m.ref
        AND t.triggered_by IS NOT DISTINCT FROM m.triggered_by
        AND (t.metadata->>'supersedable' = 'true' OR t.metadata->>'reason' IS NOT NULL)
        AND (m.metadata->>'supersedable' = 'true' OR m.metadata->>'reason' IS NOT NULL)
        AND ((t.base_sha IS NOT DISTINCT FROM m.base_sha
              AND (m.host <> 'github' OR t.pull_request_number IS NOT DISTINCT FROM m.pull_request_number)
              AND (COALESCE(t.metadata, '{}'::jsonb) - ARRAY(SELECT jsonb_array_elements_text(${JOIN_IGNORED_JSON}::jsonb)))
                  = (COALESCE(m.metadata, '{}'::jsonb) - ARRAY(SELECT jsonb_array_elements_text(${JOIN_IGNORED_JSON}::jsonb))))
          OR (m.host = 'github' AND m.pull_request_number IS NOT NULL AND t.pull_request_number IS NULL
              AND t.metadata->>'supersedable' = 'true'
              AND t.ref IS DISTINCT FROM ('refs/heads/' || (t.metadata->>'defaultBranch'))
              AND (COALESCE(t.metadata, '{}'::jsonb) - ARRAY(SELECT jsonb_array_elements_text(${COVER_IGNORED_JSON}::jsonb)))
                  = (COALESCE(m.metadata, '{}'::jsonb) - ARRAY(SELECT jsonb_array_elements_text(${COVER_IGNORED_JSON}::jsonb)))))
      FOR UPDATE OF t SKIP LOCKED
    ), twins AS (
      UPDATE scan_queue t
      SET status = 'done',
          result_json = ${json}::jsonb,
          completed_at = NOW(),
          last_error = NULL,
          metadata = COALESCE(t.metadata, '{}'::jsonb) || jsonb_build_object('coalescedFrom', cand.from_id)
      FROM cand
      WHERE t.id = cand.id AND t.status = 'queued'
      RETURNING t.id, t.event_id, t.ref, t.base_sha, t.pull_request_number, t.metadata, t.host, t.repository, t.sha
    )
    SELECT id, NULL::text AS event_id, NULL::text AS ref, NULL::text AS base_sha, NULL::int AS pull_request_number, NULL::jsonb AS metadata, NULL::text AS host, NULL::text AS repository, NULL::text AS sha, 'self' AS kind FROM moved
    UNION ALL
    SELECT id, event_id, ref, base_sha, pull_request_number, metadata, host, repository, sha, 'twin' AS kind FROM twins
  `;
  const list = Array.isArray(rows) ? rows : [];
  const outcome = await afterWrite(sql, opts, QUEUE_EVENT_KINDS.done, id, attempts, writeOutcome(list.filter((r) => r.kind === 'self'), id, attempts, 'markDone'));
  const twins = list.filter((r) => r.kind === 'twin');
  // A twin answered here is a terminal transition like any other: it reaches the feed as done.
  if (opts && opts.emit === true && outcome.updated) {
    for (const t of twins) await emitQueueEvent(sql, QUEUE_EVENT_KINDS.done, t.id, undefined, t.host, opts.sink);
  }
  return { ...outcome, twins };
}

/**
 * Mark a job as failed. If willRetry is true, the row is requeued with an
 * exponential backoff `next_run_at`. Otherwise the row is dead-lettered.
 *
 * @param {number} id
 * @param {string|Error} error
 * @param {boolean} willRetry
 * @param {Function} sql
 * @param {{claim?: {attempts:number}}} [opts]  see markDone
 * @returns {Promise<{updated:boolean, stale:boolean}>}
 */
async function markFailed(id, error, willRetry, sql, opts = {}) {
  if (!sql || typeof sql !== 'function') throw new Error('markFailed: sql tagged-template is required');
  if (id === null || id === undefined) throw new Error('markFailed: id is required');
  const errText = String(error && error.message ? error.message : error || 'unknown error').slice(0, 1000);

  const claimed = claimAttempts(opts && opts.claim, 'markFailed');

  if (willRetry) {
    // Backoff comes from the attempt this worker holds; an unclaimed (legacy)
    // write loads it. Fall back to the last entry of the backoff table for
    // any attempts value past the end.
    let attempts = claimed;
    if (attempts === null) {
      const rows = await sql`SELECT attempts FROM scan_queue WHERE id = ${id}`;
      attempts =
        Array.isArray(rows) && rows.length > 0 && typeof rows[0].attempts === 'number'
          ? rows[0].attempts
          : 1;
    }
    const backoffIdx = Math.min(attempts - 1, RETRY_BACKOFF_SECONDS.length - 1);
    const backoffSec = RETRY_BACKOFF_SECONDS[Math.max(0, backoffIdx)];
    const rows = await sql`
      WITH moved AS (
        UPDATE scan_queue
        SET status = 'queued',
            last_error = ${errText},
            next_run_at = NOW() + (${backoffSec} || ' seconds')::interval
        WHERE (${claimed}::int IS NULL OR (status = 'running' AND attempts = ${claimed}::int))
          AND id = ${id}
        RETURNING id, attempts
      ), released AS (
        UPDATE scan_slots s
        SET job_id = NULL, attempts = NULL, claimed_at = NULL
        FROM moved
        WHERE s.job_id = moved.id AND s.attempts = moved.attempts
      )
      SELECT id FROM moved
    `;
    return afterWrite(sql, opts, QUEUE_EVENT_KINDS.retry, id, claimed, writeOutcome(rows, id, claimed, 'markFailed'));
  }
  const rows = await sql`
    WITH moved AS (
      UPDATE scan_queue
      SET status = 'dead',
          last_error = ${errText},
          completed_at = NOW()
      WHERE (${claimed}::int IS NULL OR (status = 'running' AND attempts = ${claimed}::int))
        AND id = ${id}
      RETURNING id, attempts
    ), released AS (
      UPDATE scan_slots s
      SET job_id = NULL, attempts = NULL, claimed_at = NULL
      FROM moved
      WHERE s.job_id = moved.id AND s.attempts = moved.attempts
    )
    SELECT id FROM moved
  `;
  return afterWrite(sql, opts, QUEUE_EVENT_KINDS.dead, id, claimed, writeOutcome(rows, id, claimed, 'markFailed'));
}

/**
 * Re-queue a job ONCE because its scan came back read-partial from the git host
 * for the deadline alone (transient). Same row, same slot release as a retried
 * failure; `next_run_at` is the first backoff step. The one-retry bound is
 * durable in `metadata.readRetry` (no new column): the worker reads it on the
 * next claim and never asks again. Refuses (updated:false, retried:false) when
 * the row already carries the marker or has used every attempt, so it cannot loop.
 *
 * @param {number} id
 * @param {string} cause   the read status that caused it (e.g. 'deadline')
 * @param {Function} sql
 * @param {{claim?: {attempts:number}}} [opts]  see markDone
 * @returns {Promise<{updated:boolean, stale:boolean, retried:boolean}>}
 */
async function requeueForReadRetry(id, cause, sql, opts = {}) {
  if (!sql || typeof sql !== 'function') throw new Error('requeueForReadRetry: sql tagged-template is required');
  if (id === null || id === undefined) throw new Error('requeueForReadRetry: id is required');
  const claimed = claimAttempts(opts && opts.claim, 'requeueForReadRetry');
  const marker = jsonbSafeStringify({ count: 1, cause: String(cause || 'deadline').slice(0, 40), at: new Date().toISOString() });
  const backoffSec = RETRY_BACKOFF_SECONDS[0];
  const rows = await sql`
    WITH moved AS (
      UPDATE scan_queue
      SET status = 'queued',
          last_error = ${'read-partial: ' + String(cause || 'deadline').slice(0, 40)},
          next_run_at = NOW() + (${backoffSec} || ' seconds')::interval,
          metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('readRetry', ${marker}::jsonb)
      WHERE (${claimed}::int IS NULL OR (status = 'running' AND attempts = ${claimed}::int))
        AND id = ${id}
        AND attempts < ${MAX_ATTEMPTS}::int
        AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'readRetry')
      RETURNING id, attempts
    ), released AS (
      UPDATE scan_slots s
      SET job_id = NULL, attempts = NULL, claimed_at = NULL
      FROM moved
      WHERE s.job_id = moved.id AND s.attempts = moved.attempts
    )
    SELECT id FROM moved
  `;
  const retried = Array.isArray(rows) && rows.length > 0;
  return { ...writeOutcome(rows, id, claimed, 'requeueForReadRetry'), retried };
}

/**
 * Hand a running job back because this process is shutting down (a deploy
 * restart), not because the scan failed. Requeued with its next_run_at UNTOUCHED (it was due when
 * claimed, so it is due now and keeps its place: oldest first; setting NOW() sent it behind every
 * newer row, 2026-11-20), the slot freed, and
 * the attempt it consumed given back (`attempts - 1`), so a deploy never
 * counts towards MAX_ATTEMPTS. Guarded by the claim token like every write; a
 * stale run releases nothing. The caller must stop the old run's writes (the
 * process exits right after), because the next claim reuses the token.
 *
 * @param {number} id
 * @param {Function} sql
 * @param {{claim?: {attempts:number}}} [opts]  see markDone
 * @returns {Promise<{updated:boolean, stale:boolean}>}
 */
async function releaseForShutdown(id, sql, opts = {}) {
  if (!sql || typeof sql !== 'function') throw new Error('releaseForShutdown: sql tagged-template is required');
  if (id === null || id === undefined) throw new Error('releaseForShutdown: id is required');
  const claimed = claimAttempts(opts && opts.claim, 'releaseForShutdown');
  const rows = await sql`
    WITH moved AS (
      UPDATE scan_queue
      SET status = 'queued',
          attempts = GREATEST(attempts - 1, 0),
          last_error = ${SHUTDOWN_RELEASE_NOTE}
      WHERE (${claimed}::int IS NULL OR attempts = ${claimed}::int)
        AND status = 'running'
        AND id = ${id}
      RETURNING id, attempts + 1 AS claimed_attempts
    ), released AS (
      UPDATE scan_slots s
      SET job_id = NULL, attempts = NULL, claimed_at = NULL
      FROM moved
      WHERE s.job_id = moved.id AND s.attempts = moved.claimed_attempts
    )
    SELECT id FROM moved
  `;
  return writeOutcome(rows, id, claimed, 'releaseForShutdown');
}

/** Requeue a memory-deferred job (`engine:memory-budget`) without spending an attempt (KI 245). */
async function deferForMemory(id, error, sql, opts = {}) {
  const claimed = claimAttempts(opts && opts.claim, 'deferForMemory');
  const rows = await deferForMemorySql({ id, error, sql, claimed, backoffSec: opts && opts.backoffSeconds !== undefined ? opts.backoffSeconds : RETRY_BACKOFF_SECONDS[0] });
  return afterWrite(sql, opts, QUEUE_EVENT_KINDS.retry, id, claimed === null ? null : Math.max(0, claimed - 1), writeOutcome(rows, id, claimed, 'deferForMemory'));
}

/**
 * Mark a job as executed but honestly unable to be checked — Doctrine #1's
 * third state (clean / found / not checked), the terminal state added for
 * KI #113 Phase 2. Used for `api`-host rows whose target needs a capability
 * the worker does not currently have wired up (e.g. the headless-browser
 * runtime pass for a bare website URL, gated by web-runtime-gate.js /
 * KI #111). `result_json` carries the reason and an empty findings array so
 * a client reading the row the same way it reads a `done` row never mistakes
 * "not checked" for "scanned clean" — the row is NEVER marked `done` here.
 *
 * @param {number} id
 * @param {string} reason  short machine-readable code, e.g. 'web-runtime:not-configured'
 * @param {Function} sql
 * @param {{claim?: {attempts:number}}} [opts]  see markDone
 * @returns {Promise<{updated:boolean, stale:boolean}>}
 */
async function markNotChecked(id, reason, sql, opts = {}) {
  if (!sql || typeof sql !== 'function') throw new Error('markNotChecked: sql tagged-template is required');
  if (id === null || id === undefined) throw new Error('markNotChecked: id is required');
  const attempts = claimAttempts(opts && opts.claim, 'markNotChecked');
  const reasonText = String(reason || 'not-checked').slice(0, 200);
  const json = jsonbSafeStringify(buildNotCheckedResult(reasonText, opts && opts.detail));
  const rows = await sql`
    WITH moved AS (
      UPDATE scan_queue
      SET status = 'not_checked',
          result_json = ${json}::jsonb,
          completed_at = NOW(),
          last_error = ${reasonText}
      WHERE (${attempts}::int IS NULL OR (status = 'running' AND attempts = ${attempts}::int))
        AND id = ${id}
      RETURNING id, attempts
    ), released AS (
      UPDATE scan_slots s
      SET job_id = NULL, attempts = NULL, claimed_at = NULL
      FROM moved
      WHERE s.job_id = moved.id AND s.attempts = moved.attempts
    )
    SELECT id FROM moved
  `;
  return afterWrite(sql, opts, QUEUE_EVENT_KINDS.notChecked, id, attempts, writeOutcome(rows, id, attempts, 'markNotChecked'));
}

/**
 * Force-dead a job. Used when we've decided not to retry (attempts >= MAX).
 *
 * @param {number} id
 * @param {string|Error} error
 * @param {Function} sql
 * @param {{claim?: {attempts:number}}} [opts]  see markDone
 */
async function deadLetter(id, error, sql, opts = {}) {
  return markFailed(id, error, false, sql, opts);
}

/**
 * Count of rows in status='queued'. Used by /api/events/push for
 * backpressure (429 when queue is full).
 *
 * @param {Function} sql
 * @returns {Promise<number>}
 */
async function getQueueDepth(sql) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('getQueueDepth: sql tagged-template is required');
  }
  const rows = await sql`SELECT COUNT(*)::int AS depth FROM scan_queue WHERE status = 'queued'`;
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const depth = rows[0].depth;
  return typeof depth === 'number' ? depth : 0;
}

/**
 * What the dead-letter error says when the row's worker kept disappearing.
 * Built in SQL from the row's own `attempts` (so the number is the row's, not
 * a count a caller guessed), from these two pieces — exported so a test and
 * any reader can match the text without a second copy. It names the worker,
 * not the customer's code: a lost worker is not a finding.
 */
const WORKER_LOST_PREFIX = 'scan abandoned: the worker running it was lost ';
const WORKER_LOST_SUFFIX = ` times without reporting a result (limit ${MAX_ATTEMPTS} attempts). This is not a finding in your code.`;
/** The same, for a row found QUEUED with its budget already spent (left by the
 *  pre-2026-10-27 reclaim, which requeued without looking at attempts). */
const ATTEMPTS_SPENT_PREFIX = 'scan abandoned: ';
const ATTEMPTS_SPENT_SUFFIX = ` attempts were used (limit ${MAX_ATTEMPTS}) and none finished. This is not a finding in your code.`;

/**
 * Reclaim jobs that have been in status='running' for longer than the
 * stuck threshold (STUCK_RUNNING_MINUTES = the hosted scan budget plus its
 * overrun margin). A worker killed mid-scan (process restart, OOM, a deploy)
 * leaves its row orphaned; a scan that is merely slow must not be reclaimed,
 * or it runs twice.
 *
 * Reclaim respects MAX_ATTEMPTS. `claimNextJob` bumps `attempts` on every
 * claim, so a row whose worker keeps dying (OOM on a huge repo, a crash loop)
 * arrives here with `attempts` already at the cap. Before 2026-10-27 it was
 * requeued regardless and re-run forever — compute and AI budget spent each
 * time, no terminal answer for the customer. Now:
 *   attempts <  MAX_ATTEMPTS → requeued, as before
 *   attempts >= MAX_ATTEMPTS → status 'dead' (the state markFailed(willRetry
 *                              = false) writes), completed_at stamped, and
 *                              last_error says the worker was lost N times
 * The same statement also dead-letters any QUEUED row already at the cap
 * (what the old reclaim left behind), since claimNextJob refuses such a row
 * and it would otherwise sit queued for ever.
 *
 * Every row it moves out of `running` frees the capacity slot that run held
 * (`released`, same statement), matched on the claim token (job id + attempts):
 * the slot of a newer run of the same row is never touched.
 *
 * One statement, so the status change IS the exactly-once ticket: the
 * RETURNING set holds precisely the rows THIS call moved. A concurrent tick's
 * statement re-checks `status` after the row lock and moves nothing it did
 * not move itself. The caller sends the host callback for every row in
 * `deadLettered` and for no other.
 *
 * @param {Function} sql
 * @returns {Promise<{requeued:number, deadLettered:Array<{id:number, event_id:string, repository:string, sha:string, ref:string|null, pull_request_number:number|null, host:string, base_sha:string|null, triggered_by:string|null, metadata:object|null, attempts:number, last_error:string}>}>}
 */
async function reclaimStuck(sql, opts = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('reclaimStuck: sql tagged-template is required');
  }
  const rows = await sql`
    WITH due AS (
      SELECT id FROM scan_queue
      WHERE (status = 'running'
             AND started_at < NOW() - make_interval(mins => COALESCE(
               (${STUCK_TIER_MINUTES_JSON}::jsonb ->> lower(COALESCE(NULLIF(btrim(metadata->>'tier'), ''), NULLIF(btrim(metadata->>'suite'), ''), '')))::int,
               ${STUCK_RUNNING_MINUTES}::int
             )))
         OR (status = 'queued' AND attempts >= ${MAX_ATTEMPTS}::int)
      FOR UPDATE SKIP LOCKED
    ), moved AS (
      UPDATE scan_queue q
      SET status = CASE WHEN q.attempts >= ${MAX_ATTEMPTS}::int THEN 'dead' ELSE 'queued' END,
          completed_at = CASE WHEN q.attempts >= ${MAX_ATTEMPTS}::int THEN NOW() ELSE q.completed_at END,
          next_run_at = CASE
            WHEN q.attempts < ${MAX_ATTEMPTS}::int
              THEN NOW() + make_interval(secs => LEAST(
                     ${RECLAIM_BACKOFF_BASE_SECONDS}::int * power(2, GREATEST(q.attempts - 1, 0)),
                     ${RECLAIM_BACKOFF_MAX_SECONDS}::int))
            ELSE q.next_run_at
          END,
          last_error = CASE
            WHEN q.attempts < ${MAX_ATTEMPTS}::int
              THEN COALESCE(q.last_error, 'reclaimed from stuck running state')
            WHEN q.status = 'running'
              THEN ${WORKER_LOST_PREFIX}::text || q.attempts::text || ${WORKER_LOST_SUFFIX}::text
            ELSE ${ATTEMPTS_SPENT_PREFIX}::text || q.attempts::text || ${ATTEMPTS_SPENT_SUFFIX}::text
          END
      FROM due
      WHERE q.id = due.id
      RETURNING q.id, q.event_id, q.repository, q.sha, q.ref,
                q.pull_request_number, q.host, q.base_sha, q.triggered_by,
                q.metadata, q.attempts, q.status, q.last_error
    ), released AS (
      UPDATE scan_slots s
      SET job_id = NULL, attempts = NULL, claimed_at = NULL
      FROM moved
      WHERE s.job_id = moved.id AND s.attempts = moved.attempts
    )
    SELECT * FROM moved
  `;
  const moved = Array.isArray(rows) ? rows : [];
  const deadLettered = moved.filter((r) => r && r.status === 'dead');
  const reclaimSink = opts.sink || { written: 0, dropped: 0, reason: null };
  for (const r of opts.emit === true ? moved.slice(0, 20) : []) { // bounded: a sweep of many rows is one feed burst, not one request per row
    await emitQueueEvent(sql, r.status === 'dead' ? QUEUE_EVENT_KINDS.dead : QUEUE_EVENT_KINDS.reclaimed, r.id, r.attempts, r.host, reclaimSink);
  }
  return { requeued: moved.length - deadLettered.length, deadLettered };
}

/**
 * Terminal-vs-retryable classification (2026-08-18 audit advancement #11).
 * A repo that returns 404, dead credentials, or "empty repository" will
 * fail identically on every attempt — retrying burns MAX_ATTEMPTS ticks
 * and delays the dead-letter callback the customer is waiting on. Rate
 * limits and network blips ARE worth retrying, so anything that smells
 * like throttling is explicitly NOT terminal even when it carries a 403.
 *
 * @param {string} message  the scan error message
 * @returns {boolean} true when retrying cannot possibly succeed
 */
const RETRYABLE_HINT_RE = /rate limit|secondary limit|abuse detection|timed? ?out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|503|502|504/i;
const TERMINAL_RE = /\b404\b|not found|bad credentials|\b401\b|repository (?:access )?(?:blocked|disabled|unavailable)|empty repository|unknown revision|no commit found|has been archived|repository is archived|invalid repository|is no longer the head of/i;

/**
 * Terminal by the typed read failure (lib/gluecron-client.ts GitHostReadError, carried as
 * `notCheckedReason: "git-host:<kind>"`), not by a status number in the text: a 403 from
 * the host retried five times while a 401 did not. A credential the host refuses, a tree
 * it refuses at a ref, and a commit that is no longer the branch head fail identically on
 * every attempt. host_error / unreachable / no_credential stay retryable (they can clear).
 * Anything without a kind falls back to the text rule.
 */
const TERMINAL_READ_KINDS = new Set(['credential_rejected', 'tree_refused', 'ref_moved']);

function isTerminalScanResult(scanResult, message) {
  const reason = scanResult && typeof scanResult.notCheckedReason === 'string' ? scanResult.notCheckedReason : '';
  // A hosted-engine reason (scan-memory-budget.js ENGINE_REASONS): terminal when retrying meets the same wall
  // (out of memory, result too large, time, box memory budget); a transient one (could not start, crashed) retries.
  if (reason.startsWith('engine:')) return isTerminalEngineReason(reason);
  const m = /^git-host:([a-z_]+)$/.exec(reason);
  if (m) return TERMINAL_READ_KINDS.has(m[1]);
  return isTerminalScanError(message);
}

/**
 * The dead-letter text for a failed scan on its FINAL attempt. A retryable host fault (our own git-host
 * token refused) says "the scan is being retried" while attempts remain; once none are left that is false,
 * so it says retries are exhausted and the scan was not checked. One definition, used by every worker path.
 */
const RETRY_PROMISE = 'the scan is being retried';
function finalAttemptText(message, willRetry = false) {
  if (willRetry) return String(message || '');
  return String(message || '').replace(RETRY_PROMISE, 'retries are exhausted and the scan was not checked');
}

function isTerminalScanError(message) {
  const msg = String(message || '');
  if (!msg) return false;
  if (RETRYABLE_HINT_RE.test(msg)) return false;
  return TERMINAL_RE.test(msg);
}

/**
 * GT-3.15 — slot usage: how much of the hosted-scan capacity is held, by
 * whom, and whether the holder is alive. ONE definition (Doctrine #4) read by
 * every surface that shows the queue: getQueueStats below (and so /api/status),
 * and the admin Overview (lib/admin-overview.ts calls readSlotUsage).
 *
 * The cap N is scanConcurrency(); "dead" is SLOT_STALE_SECONDS — the very
 * constants the claim uses, and the SQL below tests the very same predicate
 * the claim does (`claimed_at` older than the stale window), so a slot reads
 * as dead exactly when the next claim would take it over.
 *
 * States, in the order they are decided:
 *   dead_worker  a slot (numbered <= N) is held by a worker whose heartbeat is
 *                older than SLOT_STALE_SECONDS. The next claim frees it.
 *   at_cap       every one of the N slots is held by a LIVE worker: the queue
 *                is busy and full. NEVER a dead worker — a held slot with a
 *                fresh heartbeat is a worker doing its job.
 *   draining     the cap was lowered and a live slot above it is still held, so
 *                no new scan starts until it finishes.
 *   busy         some live slots held, below the cap.
 *   idle         nothing held.
 *
 * `deferred_at_cap` is what the NEXT worker tick would defer: the due jobs
 * waiting while no slot can be claimed (it returns `deferred:
 * 'concurrency-cap'` exactly then). Ticks are not recorded anywhere, so this
 * is the live number, not a history; a missing slot row counts as claimable
 * (the claim recreates it) and a live slot above the cap blocks every claim.
 *
 * Anything that cannot be read is NOT CHECKED, never a zero (Doctrine #1):
 * readSlotUsage throws, and getQueueStats turns the throw into
 * `{ checked: false, reason }`.
 */
function slotCount(v, field) {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
    throw new Error(`malformed ${field} in the slot read`);
  }
  return n;
}

/**
 * Pure: the counts one scan_slots read produces, classified. Throws on a
 * malformed or self-contradictory row so a surface can say "not checked".
 *
 * @param {{cap:number, seeded:*, live:*, dead:*, over_cap_live:*, oldest_beat_s:*, due:*}} row
 */
function classifySlotUsage(row) {
  if (!row || typeof row !== 'object') throw new Error('malformed slot read: no row');
  const cap = row.cap;
  if (!Number.isInteger(cap) || cap < 1) throw new Error('malformed cap in the slot read');
  const seeded = slotCount(row.seeded, 'seeded');
  const live = slotCount(row.live, 'live');
  const dead = slotCount(row.dead, 'dead');
  const overCapLive = slotCount(row.over_cap_live, 'over_cap_live');
  const due = slotCount(row.due, 'due');
  if (seeded > cap || live + dead > seeded) throw new Error('inconsistent slot counts in the slot read');
  const held = live + dead;
  let oldest = null;
  if (held > 0) {
    if (row.oldest_beat_s === null || row.oldest_beat_s === undefined) throw new Error('a held slot carries no heartbeat time');
    oldest = slotCount(row.oldest_beat_s, 'oldest_beat_s');
  }
  const missing = cap - seeded;
  const blocked = overCapLive > 0;
  const claimable = blocked ? 0 : seeded - live + missing;
  let state = 'idle';
  if (dead > 0) state = 'dead_worker';
  else if (live >= cap) state = 'at_cap';
  else if (blocked) state = 'draining';
  else if (live > 0) state = 'busy';
  const usage = {
    checked: true,
    state,
    cap,
    held,
    live,
    dead_worker_slots: dead,
    over_cap_live: overCapLive,
    oldest_heartbeat_age_s: oldest,
    stale_after_s: SLOT_STALE_SECONDS,
    heartbeat_every_s: SLOT_HEARTBEAT_SECONDS,
    due_waiting: due,
    deferred_at_cap: claimable === 0 ? due : 0,
  };
  return { ...usage, summary: describeSlotUsage(usage) };
}

/** The one sentence every surface shows for a checked slot read. */
function describeSlotUsage(u) {
  const jobs = (n) => `${n} due job${n === 1 ? '' : 's'}`;
  const waiting = u.deferred_at_cap > 0 ? `; ${jobs(u.deferred_at_cap)} deferred until a slot frees` : '';
  const beat = u.oldest_heartbeat_age_s === null ? '' : `; oldest heartbeat ${u.oldest_heartbeat_age_s} s ago`;
  switch (u.state) {
    case 'dead_worker':
      return `${u.dead_worker_slots} of ${u.cap} slot${u.cap === 1 ? '' : 's'} held by a dead worker `
        + `(no heartbeat for over ${u.stale_after_s} s; oldest ${u.oldest_heartbeat_age_s} s ago) — the next claim takes it over`
        + `${u.live > 0 ? `; ${u.live} held by live workers` : ''}${waiting}`;
    case 'at_cap':
      return `${u.live} of ${u.cap} slot${u.cap === 1 ? '' : 's'} held by live workers — at the cap, busy${beat}${waiting}`;
    case 'draining':
      return `${u.live} of ${u.cap} slots held by live workers; a live slot above the cap is still held (the cap was lowered), so no new scan starts until it finishes${beat}${waiting}`;
    case 'busy':
      return `${u.live} of ${u.cap} slots held by live workers${beat}${waiting}`;
    default:
      return `0 of ${u.cap} slots held${waiting}`;
  }
}

function runSlotUsageRead(sql, cap) {
  return sql`
    WITH cfg AS (
      SELECT ${cap}::int AS n,
             ${SLOT_STALE_SECONDS}::int AS stale_s,
             ${MAX_ATTEMPTS}::int AS max_attempts
    )
    SELECT
      COUNT(*) FILTER (WHERE s.slot <= cfg.n)::int AS seeded,
      COUNT(*) FILTER (WHERE s.slot <= cfg.n AND s.job_id IS NOT NULL
                         AND s.claimed_at >= NOW() - make_interval(secs => cfg.stale_s))::int AS live,
      COUNT(*) FILTER (WHERE s.slot <= cfg.n AND s.job_id IS NOT NULL
                         AND s.claimed_at < NOW() - make_interval(secs => cfg.stale_s))::int AS dead,
      COUNT(*) FILTER (WHERE s.slot > cfg.n AND s.job_id IS NOT NULL
                         AND s.claimed_at >= NOW() - make_interval(secs => cfg.stale_s))::int AS over_cap_live,
      EXTRACT(EPOCH FROM NOW() - MIN(s.claimed_at)
        FILTER (WHERE s.slot <= cfg.n AND s.job_id IS NOT NULL))::int AS oldest_beat_s,
      (SELECT COUNT(*)::int FROM scan_queue d
        WHERE d.status = 'queued' AND d.next_run_at <= NOW()
          AND d.attempts < (SELECT max_attempts FROM cfg)) AS due
    FROM scan_slots s, cfg
  `;
}

/**
 * Read and classify the slot usage (see classifySlotUsage). Throws when the
 * table cannot be read or the answer is malformed: the caller reports NOT
 * CHECKED, it never substitutes zeros.
 *
 * @param {Function} sql
 * @param {{concurrency?:number, env?:object}} [opts]  the cap to judge against (default: scanConcurrency())
 */
async function readSlotUsage(sql, opts = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('readSlotUsage: sql tagged-template is required');
  }
  const cap = resolveConcurrency(opts, 'readSlotUsage');
  const rows = await runSlotUsageRead(sql, cap);
  const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  if (!row) throw new Error('the slot read returned no row');
  return classifySlotUsage({ cap, ...row });
}

/** A slot read that did not answer, as the stats carry it. The reason never echoes a connection string. */
function slotsNotChecked(err) {
  const raw = String(err && err.message ? err.message : err);
  const reason = /scan_slots/.test(raw) && /does not exist/i.test(raw)
    ? 'the scan_slots table does not exist yet (the first claim creates it)'
    : raw.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>').slice(0, 200);
  return { checked: false, reason: `not checked: ${reason}` };
}

/**
 * What happened to scans lately, for the health verdict (queue-recency.js): dead letters
 * and completions inside the window, and when a scan last completed / last
 * dead-lettered. The all-time counts above never recover from a past outage; this does.
 * Answers `{ checked: false, reason }` when the read fails or returns nothing readable:
 * the counts stay, and the verdict says it cannot tell.
 */
async function readRecentTerminal(sql) {
  const hours = QUEUE_HEALTH_WINDOW_HOURS;
  const rows = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM scan_queue WHERE status = 'dead' AND completed_at >= NOW() - (${hours}::int * INTERVAL '1 hour')) AS dead,
      (SELECT COUNT(*)::int FROM scan_queue WHERE status = 'done' AND completed_at >= NOW() - (${hours}::int * INTERVAL '1 hour')) AS done,
      (SELECT MAX(completed_at) FROM scan_queue WHERE status = 'done') AS last_completed_at,
      (SELECT MAX(completed_at) FROM scan_queue WHERE status = 'dead') AS last_dead_at
  `;
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || typeof row.dead !== 'number' || typeof row.done !== 'number') {
    return { checked: false, reason: 'not checked: the recent scan read returned no usable row' };
  }
  const stamp = (v) => (v instanceof Date ? v.toISOString() : typeof v === 'string' && v ? new Date(v).toISOString() : null);
  return { checked: true, window_hours: hours, dead: row.dead, done: row.done, last_completed_at: stamp(row.last_completed_at), last_dead_at: stamp(row.last_dead_at) };
}

/**
 * Queued rows that share (host, lower(repository), sha): the backlog the coalescing in markDone
 * will answer without scanning. COUNTS ONLY (no repository, no sha), so it is safe on any admin
 * surface. Not checked when the read fails.
 */
async function readDuplicateShaRows(sql) {
  const rows = await sql`
    SELECT COUNT(*)::int AS groups, COALESCE(SUM(n), 0)::int AS rows
    FROM (
      SELECT COUNT(*) AS n FROM scan_queue
      WHERE status = 'queued'
      GROUP BY host, lower(repository), sha
      HAVING COUNT(*) > 1
    ) d
  `;
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || typeof row.groups !== 'number') {
    return { checked: false, reason: 'not checked: the duplicate-sha read returned no usable row' };
  }
  return { checked: true, groups: row.groups, rows: row.rows };
}

/** How many repositories the per-repository breakdown lists. */
const REPO_BREAKDOWN_LIMIT = 10;

/**
 * The repositories holding the queue: top REPO_BREAKDOWN_LIMIT (host, repository) by queued count, with
 * their running count and the age of their oldest queued row. Counts and ages only (no sha, no event
 * id); it names repositories, so it belongs on the admin surface, never a public one. Not checked when
 * the read fails.
 */
async function readRepoBreakdown(sql) {
  const rows = await sql`
    SELECT host, MIN(repository) AS repository,
           COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
           COUNT(*) FILTER (WHERE status = 'running')::int AS running,
           EXTRACT(EPOCH FROM (NOW() - MIN(created_at) FILTER (WHERE status = 'queued')))::int AS oldest_queued_age_s
    FROM scan_queue
    WHERE status IN ('queued', 'running')
    GROUP BY host, lower(repository)
    ORDER BY queued DESC, running DESC, host, lower(repository)
    LIMIT ${REPO_BREAKDOWN_LIMIT}
  `;
  const list = Array.isArray(rows) ? rows : [];
  if (list.some((r) => !r || typeof r.repository !== 'string' || typeof r.host !== 'string')) {
    return { checked: false, reason: 'not checked: the per-repository read returned rows it could not parse' };
  }
  return {
    checked: true,
    repos: list.map((r) => ({
      host: r.host,
      repository: r.repository,
      queued: Number(r.queued) || 0,
      running: Number(r.running) || 0,
      oldest_queued_age_s: r.oldest_queued_age_s === null || r.oldest_queued_age_s === undefined ? null : Number(r.oldest_queued_age_s),
    })),
  };
}

/** A recent read that did not answer. Never echoes a connection string. */
function recentNotChecked(err) {
  const raw = String(err && err.message ? err.message : err).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>').slice(0, 200);
  return { checked: false, reason: `not checked: ${raw}` };
}

/**
 * Full queue posture for /api/status (advancement #11: "queue depth on
 * /api/status"). Grouped counts plus the age of the oldest waiting job — the
 * number that says "the queue is moving" or "nothing has been picked up for
 * an hour" — and, since GT-3.15, `slots`: capacity held out of the cap, the
 * oldest heartbeat age, deferred-at-cap work, and whether a held slot belongs
 * to a dead worker (readSlotUsage). The slot read is independent: when it
 * cannot answer, `slots` is `{ checked: false, reason }` and the counts are
 * unaffected; the counts failing still throws, as before.
 *
 * @param {Function} sql
 * @param {{concurrency?:number, env?:object}} [opts]
 * @returns {Promise<{queued:number, running:number, done:number, dead:number, oldest_queued_age_s:number|null,
 *   slots: object}>}
 */
async function getQueueStats(sql, opts = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('getQueueStats: sql tagged-template is required');
  }
  const [rows, slots, recent, duplicateShaRows, repoBreakdown] = await Promise.all([
    sql`
      SELECT status, COUNT(*)::int AS n,
             EXTRACT(EPOCH FROM (NOW() - MIN(created_at)))::int AS oldest_age_s
      FROM scan_queue
      GROUP BY status
    `,
    readSlotUsage(sql, opts).catch(slotsNotChecked),
    readRecentTerminal(sql).catch(recentNotChecked),
    readDuplicateShaRows(sql).catch(recentNotChecked),
    opts.repoBreakdown === true ? readRepoBreakdown(sql).catch(recentNotChecked) : { checked: false, reason: 'not requested: pass { repoBreakdown: true } (the admin reader does; /api/status polls stay cheap)' },
  ]);
  const stats = { queued: 0, running: 0, done: 0, dead: 0, oldest_queued_age_s: null };
  for (const r of Array.isArray(rows) ? rows : []) {
    if (r.status in stats) stats[r.status] = r.n;
    if (r.status === 'queued') stats.oldest_queued_age_s = r.oldest_age_s;
  }
  return { ...stats, slots, recent, duplicateShaRows, repoBreakdown };
}

/**
 * The queue store with event emission switched on for every transition, for the
 * worker tick to hand to runWorkerTick once the console schema is asserted. `sink`
 * ({written, dropped, reason}, owned by the one request) collects what the feed did.
 * Everything not wrapped is the store's own function.
 */
function withQueueEvents(base, sink) {
  const on = (opts) => ({ ...(opts || {}), emit: true, sink });
  return {
    ...base,
    claimNextJob: (sql, opts) => base.claimNextJob(sql, on(opts)),
    claimNextJobOutcome: (sql, opts) => base.claimNextJobOutcome(sql, on(opts)),
    markDone: (id, r, sql, opts) => base.markDone(id, r, sql, on(opts)),
    markFailed: (id, e, retry, sql, opts) => base.markFailed(id, e, retry, sql, on(opts)),
    deferForMemory: (id, e, sql, opts) => base.deferForMemory(id, e, sql, on(opts)),
    markNotChecked: (id, why, sql, opts) => base.markNotChecked(id, why, sql, on(opts)),
    deadLetter: (id, e, sql, opts) => base.markFailed(id, e, false, sql, on(opts)),
    reclaimStuck: (sql, opts) => base.reclaimStuck(sql, on(opts)),
  };
}

/**
 * How many hosted scans are running RIGHT NOW: rows in status='running' that started inside the
 * stuck window (an older one is an orphan whose worker is gone, not work a deploy would kill).
 * The deploy drain (scripts/deploy/drain-wait.js, via /api/scan/worker/running) waits on this.
 * @param {Function} sql
 * @returns {Promise<number>}
 */
async function countRunning(sql) {
  if (!sql || typeof sql !== 'function') throw new Error('countRunning: sql tagged-template is required');
  const rows = await sql`
    SELECT COUNT(*)::int AS n FROM scan_queue
    WHERE status = 'running'
      AND started_at > NOW() - make_interval(mins => COALESCE(
        (${STUCK_TIER_MINUTES_JSON}::jsonb ->> lower(COALESCE(NULLIF(btrim(metadata->>'tier'), ''), NULLIF(btrim(metadata->>'suite'), ''), '')))::int,
        ${STUCK_RUNNING_MINUTES}::int
      ))
  `;
  return Array.isArray(rows) && rows[0] ? Number(rows[0].n) || 0 : 0;
}

module.exports = {
  MERGE_GATE_REASON, REREQUEST_REASON, INSTALL_REASON, INSTALL_FIRST_VERDICT_KEY, PRIORITY_STARVE_MINUTES, FAIRNESS_EVERY,
  ownerCapFor, extractOwner, planFairDrainOrder, evaluateOwnerCapCompliance,
  CLAIM_WINDOW, COVER_IGNORED_METADATA_KEYS, QUEUE_REASON_MAX_LEN, SUPERSEDES_MAX_LEN, JOIN_IGNORED_METADATA_KEYS,
  withQueueEvents, QUEUE_EVENT_KINDS, emitQueueEvent, ensureScanQueueTable, ensureScanSlots, scanConcurrency,
  enqueueScan, claimNextJob, claimNextJobOutcome, claimOf, heartbeatSlot,
  getScanByEventId, getScanById, recordCallbackVia, recordCallbackDelivery, buildCallbackRecord, CALLBACK_OUTCOMES,
  markDone, markFailed, requeueForReadRetry, releaseForShutdown, markNotChecked, deadLetter,
  getQueueDepth, getQueueStats, readRecentTerminal, readDuplicateShaRows,
  readSlotUsage, classifySlotUsage, describeSlotUsage, reclaimStuck,
  isTerminalScanError, finalAttemptText, isTerminalScanResult, deferForMemory,
  normalizeHost, publicStatusFor, PUBLIC_STATUS_MAP, KNOWN_HOSTS, REPO_HOSTS, DEFAULT_HOST,
  MAX_ATTEMPTS, RECLAIM_BACKOFF_BASE_SECONDS, RECLAIM_BACKOFF_MAX_SECONDS,
  SCAN_CONCURRENCY_DEFAULT, SCAN_CONCURRENCY_MAX, SLOT_HEARTBEAT_SECONDS, SLOT_STALE_SECONDS,
  DEFERRED_CONCURRENCY_CAP, DEFERRED_PAUSED, QUEUE_PAUSED_REASON, QUEUE_PAUSED_CONTROL_KEY,
  readScanQueuePauseState, setScanQueuePaused, isQueuePausedByEnv,
  resolveTenantDailyQuota, quotaRefusalResponse, checkTenantQueueQuota, selectFairQueueCandidate, assignTenantShard, parseWorkerShardsConfig, resolveQueueShardCount, claimNextJobInShards, withShardScopedClaim,
  selectNextFairJob, evaluateTenantQuota, simulateFairnessP95,
  WORKER_LOST_PREFIX, WORKER_LOST_SUFFIX, STUCK_RUNNING_MINUTES, countRunning,
  STUCK_MARGIN_MINUTES, STUCK_GRACE_MS, HOSTED_SCAN_BUDGET_MS, HOSTED_LOAD_ALLOWANCE_MS,
  TIER_SCAN_BUDGET_MS, normalizeBudgetTier, getHostedScanBudgetMs,
  getStuckScanThresholdMinutes, getStuckScanThresholdMs, RETRY_BACKOFF_SECONDS,
  SCAN_QUEUE_NOTIFY_CHANNEL, notifyScanQueueReady, createScanQueueListener,
};
