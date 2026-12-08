'use strict';

/**
 * Per-tenant fairness quota admission, round-robin candidate selection, and
 * shard-scoped SKIP LOCKED claiming for `scan_queue` (GT-S.22 + GT-S.23).
 *
 * Bridges `src/core/tenant-fairness-quota.js` and `src/core/scan-queue-partitioner.js`
 * into the hosted PostgreSQL scan queue with fail-closed three-state honesty.
 */

const {
  DEFAULT_GLOBAL_CONCURRENCY,
  DEFAULT_PER_TENANT_CAP,
  selectNextFairJob,
  evaluateTenantQuota,
  simulateFairnessP95,
} = require('../../../src/core/tenant-fairness-quota');
const {
  DEFAULT_SHARD_COUNT,
  MAX_SHARD_COUNT,
  computeTenantShardKey,
} = require('../../../src/core/scan-queue-partitioner');
const { extractOwner } = require('../../../src/core/queue-owner-round-robin');
const {
  QUEUE_PAUSED_CONTROL_KEY,
  DEFERRED_PAUSED,
  QUEUE_PAUSED_REASON,
  isQueuePausedByEnv,
  buildPausedOutcome,
} = require('./scan-queue-pause');

const DEFAULT_SNAPSHOT_LIMIT = 200;
const SLOT_STALE_SECONDS = 90;
const MAX_ATTEMPTS = 5;
const TENANT_DAILY_QUOTA_ENV = 'GATETEST_TENANT_DAILY_SCAN_QUOTA';
const WORKER_SHARDS_ENV = 'GATETEST_WORKER_SHARDS';
const QUEUE_SHARD_COUNT_ENV = 'GATETEST_SCAN_QUEUE_SHARD_COUNT';
const MAX_SHARD_KEY = MAX_SHARD_COUNT - 1;
const MAX_ASSIGNED_SHARDS = MAX_SHARD_COUNT;

/**
 * Resolve the per-tenant daily scan quota for `enqueueScan` (GT-S.22).
 * Explicit `dailyQuota` takes precedence; otherwise reads `GATETEST_TENANT_DAILY_SCAN_QUOTA`.
 * Unset/blank leaves quota unconfigured; malformed values fail closed (`dailyLimit: NaN`).
 *
 * @param {{dailyQuota?:number|null, env?:Record<string,string|undefined>}} [opts]
 */
function resolveTenantDailyQuota({ dailyQuota = null, env = process.env } = {}) {
  if (dailyQuota !== null && dailyQuota !== undefined) {
    return { enforced: true, dailyLimit: dailyQuota, source: 'explicit' };
  }
  const raw = env && env[TENANT_DAILY_QUOTA_ENV];
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { enforced: false, dailyLimit: null, source: 'unset' };
  }
  const text = String(raw).trim();
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    if (Number.isSafeInteger(n)) return { enforced: true, dailyLimit: n, source: 'env' };
  }
  console.warn(`[scan-queue-fairness] ${TENANT_DAILY_QUOTA_ENV}=${JSON.stringify(text.slice(0, 40))} is invalid — failing closed`);
  return { enforced: true, dailyLimit: Number.NaN, source: 'env_invalid' };
}

/**
 * Translate a refused `enqueueScan` quota verdict into an honest HTTP/worker
 * response (`429` for `quota_exceeded`, `503` for `not_checked`). Returns `null`
 * when admission succeeded or no quota verdict is present.
 *
 * @param {object|null|undefined} enq
 */
function quotaRefusalResponse(enq) {
  if (!enq || !enq.quota || enq.quota.allowed === true) return null;
  if (enq.quota.status === 'quota_exceeded') {
    return {
      status: 429,
      state: 'not_checked',
      code: 'TENANT_DAILY_QUOTA_EXCEEDED',
      retryAfter: '3600',
      body: {
        queued: false,
        state: 'not_checked',
        code: 'TENANT_DAILY_QUOTA_EXCEEDED',
        error: 'Tenant daily scan quota exceeded',
        quota: enq.quota,
      },
    };
  }
  return {
    status: 503,
    state: 'not_checked',
    code: 'TENANT_QUOTA_NOT_CHECKED',
    retryAfter: '60',
    body: {
      queued: false,
      state: 'not_checked',
      code: 'TENANT_QUOTA_NOT_CHECKED',
      error: 'Tenant daily scan quota could not be checked',
      quota: enq.quota,
    },
  };
}

function resolveCanonicalTenant(repository, owner) {
  const raw = typeof owner === 'string' && owner.trim() ? owner.trim() : extractOwner(repository);
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Evaluate a tenant's daily queue quota against live `scan_queue` admissions
 * using `evaluateTenantQuota` (GT-S.22). Fail-closed: an unreadable database or
 * malformed metric returns `{ allowed: false, status: 'not_checked', checked: false }`.
 *
 * @param {Function|null|undefined} sql
 * @param {{repository?:string, owner?:string, dailyLimit:number, host?:string|null}} opts
 */
async function checkTenantQueueQuota(sql, { repository, owner, dailyLimit, host = null } = {}) {
  const tenantId = resolveCanonicalTenant(repository, owner);
  if (!tenantId) {
    return evaluateTenantQuota({ tenantId: null, usageToday: 0, dailyLimit, storeReadable: true });
  }
  if (typeof sql !== 'function') {
    return evaluateTenantQuota({ tenantId, usageToday: 0, dailyLimit, storeReadable: false });
  }
  try {
    const rows = host
      ? await sql`
          SELECT COUNT(*)::int AS usage_today
          FROM scan_queue
          WHERE host = ${host}
            AND lower(split_part(repository, '/', 1)) = ${tenantId}
            AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        `
      : await sql`
          SELECT COUNT(*)::int AS usage_today
          FROM scan_queue
          WHERE lower(split_part(repository, '/', 1)) = ${tenantId}
            AND created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        `;
    const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    if (!row || row.usage_today === undefined || row.usage_today === null) {
      return evaluateTenantQuota({ tenantId, usageToday: NaN, dailyLimit, storeReadable: false });
    }
    const usageToday = Number(row.usage_today);
    return evaluateTenantQuota({ tenantId, usageToday, dailyLimit, storeReadable: true });
  } catch (err) { // error-ok — fail-closed quota verdict; never leak driver text
    console.warn('[scan-queue-fairness] quota lookup failed:', err && err.message ? err.message : err);
    return evaluateTenantQuota({ tenantId, usageToday: 0, dailyLimit, storeReadable: false });
  }
}

/**
 * Snapshot due pending jobs, active running counts per tenant, and last claim
 * timestamps per tenant from `scan_queue`, then delegate to `selectNextFairJob`
 * from `src/core/tenant-fairness-quota.js` (GT-S.22).
 */
async function selectFairQueueCandidate(sql, {
  globalConcurrency = DEFAULT_GLOBAL_CONCURRENCY,
  perTenantCap = DEFAULT_PER_TENANT_CAP,
  snapshotLimit = DEFAULT_SNAPSHOT_LIMIT,
} = {}) {
  if (typeof sql !== 'function') {
    return { status: 'not_checked', job: null, tenant: null, deferredByCap: [], reason: 'quota_store_unreadable' };
  }
  try {
    const [pendingRows, activeRows, recentRows] = await Promise.all([
      sql`
        SELECT id, event_id, repository, host, sha,
               EXTRACT(EPOCH FROM created_at) * 1000 AS queued_at_ms
        FROM scan_queue
        WHERE status = 'queued'
          AND next_run_at <= NOW()
          AND attempts < ${MAX_ATTEMPTS}::int
        ORDER BY next_run_at ASC, id ASC
        LIMIT ${snapshotLimit}::int
      `,
      sql`
        SELECT lower(split_part(repository, '/', 1)) AS tenant, COUNT(*)::int AS active
        FROM scan_queue
        WHERE status = 'running'
        GROUP BY 1
      `,
      sql`
        SELECT lower(split_part(repository, '/', 1)) AS tenant,
               MAX(EXTRACT(EPOCH FROM started_at) * 1000) AS last_claimed_ms
        FROM scan_queue
        WHERE started_at IS NOT NULL
        GROUP BY 1
      `,
    ]);
    const pendingJobs = (Array.isArray(pendingRows) ? pendingRows : []).map((r) => ({
      ...r,
      tenantId: resolveCanonicalTenant(r.repository),
      queuedAt: Number(r.queued_at_ms) || 0,
    }));
    const activeCountByTenant = Object.create(null);
    for (const r of Array.isArray(activeRows) ? activeRows : []) {
      if (r && r.tenant) activeCountByTenant[r.tenant] = Number(r.active) || 0;
    }
    const lastClaimedAtByTenant = Object.create(null);
    for (const r of Array.isArray(recentRows) ? recentRows : []) {
      if (r && r.tenant && r.last_claimed_ms !== null && r.last_claimed_ms !== undefined) {
        lastClaimedAtByTenant[r.tenant] = Number(r.last_claimed_ms);
      }
    }
    const selected = selectNextFairJob({
      pendingJobs,
      activeCountByTenant,
      lastClaimedAtByTenant,
      globalConcurrency,
      perTenantCap,
    });
    return { status: 'ok', ...selected };
  } catch (err) { // error-ok — fail-closed three-state snapshot
    console.warn('[scan-queue-fairness] fair candidate snapshot failed:', err && err.message ? err.message : err);
    return { status: 'not_checked', job: null, tenant: null, deferredByCap: [], reason: 'fairness_snapshot_unreadable' };
  }
}

/** Compute deterministic tenant shard assignment via `src/core/scan-queue-partitioner.js` (GT-S.23). */
function assignTenantShard(repository, opts = {}) {
  return computeTenantShardKey(repository, opts);
}

/** Parse opt-in `GATETEST_WORKER_SHARDS` (GT-S.23); unset is unscoped, malformed fails closed. */
function parseWorkerShardsConfig(env = process.env) {
  const raw = env && env.GATETEST_WORKER_SHARDS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return { configured: false, ok: true, assignedShards: null };
  const parts = String(raw).split(',');
  if (parts.length > MAX_ASSIGNED_SHARDS) {
    return { configured: true, ok: false, assignedShards: null, reason: `${WORKER_SHARDS_ENV} exceeds max ${MAX_ASSIGNED_SHARDS} entries` };
  }
  const seen = new Set();
  const assignedShards = [];
  for (const part of parts) {
    const seg = part.trim();
    if (!/^\d+$/.test(seg)) return { configured: true, ok: false, assignedShards: null, reason: `invalid ${WORKER_SHARDS_ENV} entry ${JSON.stringify(seg.slice(0, 32))}` };
    const n = Number(seg);
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_SHARD_KEY) {
      return { configured: true, ok: false, assignedShards: null, reason: `shard id out of range 0..${MAX_SHARD_KEY}: ${seg.slice(0, 32)}` };
    }
    if (!seen.has(n)) { seen.add(n); assignedShards.push(n); }
  }
  return { configured: true, ok: true, assignedShards };
}

/** Resolve opt-in queue shard count (`shardCount` or `GATETEST_SCAN_QUEUE_SHARD_COUNT`); malformed fails closed. */
function resolveQueueShardCount({ shardCount = null, env = process.env } = {}) {
  if (shardCount !== null && shardCount !== undefined) {
    return (Number.isInteger(shardCount) && shardCount >= 1 && shardCount <= MAX_SHARD_COUNT)
      ? { configured: true, ok: true, shardCount }
      : { configured: true, ok: false, shardCount: null, reason: `shardCount must be an integer in 1..${MAX_SHARD_COUNT}` };
  }
  const raw = env && env.GATETEST_SCAN_QUEUE_SHARD_COUNT;
  if (raw === undefined || raw === null || String(raw).trim() === '') return { configured: false, ok: true, shardCount: null };
  const text = String(raw).trim();
  if (/^[1-9]\d*$/.test(text)) {
    const n = Number(text);
    if (Number.isSafeInteger(n) && n >= 1 && n <= MAX_SHARD_COUNT) return { configured: true, ok: true, shardCount: n };
  }
  console.warn(`[scan-queue-fairness] ${QUEUE_SHARD_COUNT_ENV}=${JSON.stringify(text.slice(0, 40))} is invalid — failing closed`);
  return { configured: true, ok: false, shardCount: null, reason: `${QUEUE_SHARD_COUNT_ENV} must be an integer in 1..${MAX_SHARD_COUNT}` };
}

function normalizeAssignedShards(assignedShards) {
  if (!Array.isArray(assignedShards) || assignedShards.length === 0 || assignedShards.length > MAX_ASSIGNED_SHARDS) return null;
  const unique = [];
  const seen = new Set();
  for (const raw of assignedShards) {
    if (!Number.isInteger(raw) || raw < 0 || raw > MAX_SHARD_KEY) return null;
    if (!seen.has(raw)) { seen.add(raw); unique.push(raw); }
  }
  return unique.length > 0 ? unique : null;
}

/**
 * Atomically claim the next ready job strictly within `assignedShards` using
 * `FOR UPDATE OF q SKIP LOCKED` and `scan_slots` (GT-S.23), while honoring the
 * `scan_queue_paused` kill switch (KI 129). Never claims a row outside the
 * caller's assigned shards.
 */
async function claimNextJobInShards(sql, {
  assignedShards,
  concurrency = DEFAULT_GLOBAL_CONCURRENCY,
  env = process.env,
} = {}) {
  if (typeof sql !== 'function') {
    throw new Error('claimNextJobInShards: sql tagged-template is required');
  }
  const shards = normalizeAssignedShards(assignedShards);
  if (!shards) {
    return {
      status: 'not_checked',
      job: null,
      deferred: null,
      notChecked: true,
      reason: 'not checked: assignedShards must be a non-empty array of non-negative integers',
      concurrency,
    };
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error('claimNextJobInShards: concurrency must be a positive integer');
  }
  if (isQueuePausedByEnv(env)) {
    return { status: 'not_checked', ...buildPausedOutcome(concurrency) };
  }

  const rows = await sql`
    WITH cfg AS NOT MATERIALIZED (
      SELECT ${concurrency}::int AS n,
             ${SLOT_STALE_SECONDS}::int AS stale_s,
             ${MAX_ATTEMPTS}::int AS max_attempts,
             ${shards}::smallint[] AS assigned_shards
    ), paused AS (
      SELECT EXISTS (
        SELECT 1 FROM medic_controls
        WHERE key = ${QUEUE_PAUSED_CONTROL_KEY}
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
    ), next_indexed AS (
      SELECT q.id FROM scan_queue q, cfg
      WHERE EXISTS (SELECT 1 FROM slot)
        AND q.status = 'queued'
        AND q.shard_key IS NOT NULL
        AND q.shard_key = ANY(cfg.assigned_shards)
        AND q.next_run_at <= NOW()
        AND q.attempts < cfg.max_attempts
      ORDER BY q.next_run_at ASC, q.id ASC
      FOR UPDATE OF q SKIP LOCKED
      LIMIT 1
    ), next_legacy AS (
      SELECT q.id FROM scan_queue q, cfg
      WHERE EXISTS (SELECT 1 FROM slot)
        AND NOT EXISTS (SELECT 1 FROM next_indexed)
        AND q.status = 'queued'
        AND q.shard_key IS NULL
        AND q.metadata ? 'shardKey'
        AND q.next_run_at <= NOW()
        AND q.attempts < cfg.max_attempts
        AND (CASE WHEN (q.metadata->>'shardKey') ~ '^[0-9]{1,5}$' THEN (q.metadata->>'shardKey')::int ELSE -1 END) = ANY(cfg.assigned_shards::int[])
      ORDER BY q.next_run_at ASC, q.id ASC
      FOR UPDATE OF q SKIP LOCKED
      LIMIT 1
    ), next AS (
      SELECT id FROM next_indexed
      UNION ALL
      SELECT id FROM next_legacy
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
                q.triggered_by, q.metadata, q.created_at, q.shard_key
    ), taken AS (
      UPDATE scan_slots s
      SET job_id = claimed.id, attempts = claimed.attempts, claimed_at = NOW()
      FROM slot, claimed
      WHERE s.slot = slot.slot
      RETURNING s.slot
    )
    SELECT 'claimed' AS outcome, c.id, c.event_id, c.repository, c.sha, c.ref,
           c.pull_request_number, c.host, c.attempts, c.base_sha,
           c.triggered_by, c.metadata, c.created_at, c.shard_key, NULL::int AS slot_count
    FROM claimed c
    UNION ALL
    SELECT 'paused', NULL::bigint, NULL::text, NULL::text, NULL::text, NULL::text,
           NULL::int, NULL::text, NULL::int, NULL::text, NULL::text, NULL::jsonb, NULL::timestamptz, NULL::smallint, NULL::int
    WHERE (SELECT is_paused FROM paused)
    UNION ALL
    SELECT 'at-cap', NULL::bigint, NULL::text, NULL::text, NULL::text, NULL::text,
           NULL::int, NULL::text, NULL::int, NULL::text, NULL::text, NULL::jsonb, NULL::timestamptz, NULL::smallint,
           (SELECT COUNT(*)::int FROM scan_slots z, cfg WHERE z.slot <= cfg.n)
    WHERE NOT EXISTS (SELECT 1 FROM slot)
      AND NOT (SELECT is_paused FROM paused)
      AND (
        EXISTS (
          SELECT 1 FROM scan_queue d, cfg
          WHERE d.status = 'queued' AND d.shard_key IS NOT NULL
            AND d.shard_key = ANY(cfg.assigned_shards)
            AND d.next_run_at <= NOW() AND d.attempts < cfg.max_attempts
        )
        OR EXISTS (
          SELECT 1 FROM scan_queue d, cfg
          WHERE d.status = 'queued' AND d.shard_key IS NULL AND d.metadata ? 'shardKey'
            AND d.next_run_at <= NOW() AND d.attempts < cfg.max_attempts
            AND (CASE WHEN (d.metadata->>'shardKey') ~ '^[0-9]{1,5}$' THEN (d.metadata->>'shardKey')::int ELSE -1 END) = ANY(cfg.assigned_shards::int[])
        )
      )
  `;

  const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  if (!row) return { status: 'ok', job: null, deferred: null, concurrency };
  if (row.outcome === 'paused') {
    return {
      status: 'not_checked',
      job: null,
      deferred: DEFERRED_PAUSED,
      notChecked: true,
      reason: QUEUE_PAUSED_REASON,
      concurrency,
    };
  }
  if (row.outcome === 'at-cap') {
    return { status: 'ok', job: null, deferred: 'concurrency-cap', concurrency, slotCount: Number(row.slot_count) || 0 };
  }
  const { outcome: _outcome, slot_count: _slotCount, ...job } = row;
  void _outcome;
  void _slotCount;
  return { status: 'ok', job, deferred: null, concurrency };
}

/** Wrap `queueStore` so claims stay strictly inside `assignedShards`; invalid shards fail closed without fallback. */
function withShardScopedClaim(queueStore, { assignedShards, env: defaultEnv } = {}) {
  if (!queueStore || typeof queueStore !== 'object') throw new Error('withShardScopedClaim: queueStore is required');
  const shards = normalizeAssignedShards(assignedShards);
  const claimOutcome = async (sql, opts = {}) => {
    const effectiveEnv = (opts && opts.env) || defaultEnv || process.env;
    const concurrency = (opts && opts.concurrency !== undefined && opts.concurrency !== null)
      ? opts.concurrency
      : (typeof queueStore.scanConcurrency === 'function' ? queueStore.scanConcurrency(effectiveEnv) : DEFAULT_GLOBAL_CONCURRENCY);
    if (!shards) {
      return { status: 'not_checked', job: null, deferred: 'invalid-shards', notChecked: true, reason: `not checked: assignedShards must be a non-empty array of integers in 0..${MAX_SHARD_KEY}`, concurrency };
    }
    let out = await claimNextJobInShards(sql, { assignedShards: shards, concurrency, env: effectiveEnv });
    if (out.deferred === 'concurrency-cap' && out.slotCount < concurrency && typeof queueStore.ensureScanSlots === 'function') {
      await queueStore.ensureScanSlots(sql, { concurrency });
      out = await claimNextJobInShards(sql, { assignedShards: shards, concurrency, env: effectiveEnv });
    }
    if (out.job && opts && opts.emit === true && typeof queueStore.emitQueueEvent === 'function') {
      const kind = (queueStore.QUEUE_EVENT_KINDS && queueStore.QUEUE_EVENT_KINDS.claimed) || 'queue.claimed';
      await queueStore.emitQueueEvent(sql, kind, out.job.id, out.job.attempts, out.job.host, opts.sink);
    }
    if (out.notChecked) {
      return { status: 'not_checked', job: null, deferred: out.deferred || 'invalid-shards', notChecked: true, reason: out.reason, concurrency: out.concurrency };
    }
    return { status: 'ok', job: out.job, deferred: out.deferred, concurrency: out.concurrency };
  };
  return {
    ...queueStore,
    assignedShards: shards ? [...shards] : null,
    claimNextJobOutcome: claimOutcome,
    claimNextJob: async (sql, opts = {}) => (await claimOutcome(sql, opts)).job,
  };
}

module.exports = {
  DEFAULT_GLOBAL_CONCURRENCY, DEFAULT_PER_TENANT_CAP, DEFAULT_SHARD_COUNT, MAX_SHARD_COUNT,
  TENANT_DAILY_QUOTA_ENV, WORKER_SHARDS_ENV, QUEUE_SHARD_COUNT_ENV,
  resolveTenantDailyQuota, quotaRefusalResponse, checkTenantQueueQuota, selectFairQueueCandidate,
  assignTenantShard, parseWorkerShardsConfig, resolveQueueShardCount, claimNextJobInShards, withShardScopedClaim,
  selectNextFairJob, evaluateTenantQuota, simulateFairnessP95, computeTenantShardKey,
};
