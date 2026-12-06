'use strict';

/**
 * GT-F.122 — Per-tenant concurrency cap and round-robin claim query builder
 * for PostgreSQL `scan_queue` (schema: website/migrations/schema/0001_baseline.sql).
 */

const DEFAULT_TABLE_NAME = 'scan_queue';
const DEFAULT_PER_OWNER_CAP = 2;
const MIN_PER_OWNER_CAP = 1;
const MAX_PER_OWNER_CAP = 50;
const DEFAULT_LEASE_SECONDS = 300;
const MIN_LEASE_SECONDS = 30;
const MAX_LEASE_SECONDS = 3600;
const DEFAULT_BATCH_SIZE = 10;
const MAX_BATCH_SIZE = 1000;
const MAX_WORKER_ID_LEN = 128;
const PG_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const PENDING_STATUSES = new Set(['queued', 'pending']);
const RUNNING_STATUSES = new Set(['running']);

function assertIntInRange(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function validateTableName(tableName) {
  if (typeof tableName !== 'string' || !PG_IDENT_RE.test(tableName)) {
    throw new Error('tableName must be a valid PostgreSQL identifier (1-63 ASCII letters, digits, underscores)');
  }
  return tableName;
}

function validateWorkerId(workerId) {
  if (typeof workerId !== 'string') throw new Error('workerId must be a non-empty string');
  const trimmed = workerId.trim();
  if (!trimmed || trimmed.length > MAX_WORKER_ID_LEN) {
    throw new Error(`workerId must be 1-${MAX_WORKER_ID_LEN} characters`);
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) throw new Error('workerId must not contain control characters');
  }
  return trimmed;
}

function extractOwner(input) {
  const raw = typeof input === 'string'
    ? input
    : (input && typeof input === 'object' ? (input.owner ?? input.repository ?? input.repo_full_name ?? null) : null);
  if (typeof raw !== 'string') return null;
  const head = raw.trim().split('/')[0].trim().toLowerCase();
  return head || null;
}

function toTimestampMs(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toOwnerMap(input, parseValue) {
  const out = new Map();
  if (!input) return out;
  const entries = input instanceof Map ? Array.from(input.entries()) : Object.entries(input);
  for (const [k, v] of entries) {
    const owner = extractOwner(k);
    if (owner) out.set(owner, parseValue(v));
  }
  return out;
}

function formatClaimSql(table) {
  return [
    'WITH running_per_owner AS (',
    "  SELECT lower(split_part(repository, '/', 1)) AS owner, COUNT(*)::int AS running_count",
    `  FROM ${table} WHERE status = 'running' GROUP BY 1`,
    '), owner_recency AS (',
    "  SELECT lower(split_part(repository, '/', 1)) AS owner, MAX(started_at) AS last_started_at",
    `  FROM ${table} WHERE started_at IS NOT NULL GROUP BY 1`,
    '), candidate AS (',
    `  SELECT q.id FROM ${table} q`,
    "  LEFT JOIN running_per_owner r ON r.owner = lower(split_part(q.repository, '/', 1))",
    "  LEFT JOIN owner_recency o ON o.owner = lower(split_part(q.repository, '/', 1))",
    "  WHERE q.status = 'queued' AND q.next_run_at <= NOW()",
    '    AND COALESCE(r.running_count, 0) < $2::int',
    '  ORDER BY COALESCE(r.running_count, 0) ASC, o.last_started_at ASC NULLS FIRST, q.created_at ASC, q.id ASC',
    '  FOR UPDATE OF q SKIP LOCKED',
    '  LIMIT 1',
    ')',
    `UPDATE ${table} q`,
    "SET status = 'running', attempts = q.attempts + 1, started_at = NOW(),",
    "    metadata = COALESCE(q.metadata, '{}'::jsonb) || jsonb_build_object(",
    "      'worker_id', $1::text, 'lease_expires_at', (NOW() + make_interval(secs => $3::int))::text",
    '    )',
    'FROM candidate WHERE q.id = candidate.id',
    "RETURNING q.id, q.event_id, q.repository, lower(split_part(q.repository, '/', 1)) AS owner,",
    '          q.host, q.sha, q.status, q.attempts, q.created_at, q.started_at, q.metadata',
  ].join('\n');
}

/** Build parameterized `{ sql, params }` (`$1=workerId, $2=perOwnerCap, $3=leaseSeconds`). */
function buildOwnerFairClaimQuery(opts) {
  if (!opts || typeof opts !== 'object') throw new Error('options object is required');
  const workerId = validateWorkerId(opts.workerId);
  const perOwnerCap = assertIntInRange(
    opts.perOwnerCap === undefined ? DEFAULT_PER_OWNER_CAP : opts.perOwnerCap,
    MIN_PER_OWNER_CAP, MAX_PER_OWNER_CAP, 'perOwnerCap',
  );
  const leaseSeconds = assertIntInRange(
    opts.leaseSeconds === undefined ? DEFAULT_LEASE_SECONDS : opts.leaseSeconds,
    MIN_LEASE_SECONDS, MAX_LEASE_SECONDS, 'leaseSeconds',
  );
  const table = validateTableName(opts.tableName === undefined ? DEFAULT_TABLE_NAME : opts.tableName);
  return { sql: formatClaimSql(table), params: [workerId, perOwnerCap, leaseSeconds] };
}

function countByOwner(jobs, allowedStatuses) {
  const counts = new Map();
  for (const job of jobs) {
    if (!job || typeof job !== 'object') return null;
    if (job.status !== undefined && !allowedStatuses.has(job.status)) continue;
    const owner = extractOwner(job);
    if (!owner) return null;
    counts.set(owner, (counts.get(owner) || 0) + 1);
  }
  return counts;
}

/** Audit live queue state with three-state honesty (`PASSED` | `BLOCKED` | `NOT CHECKED`). */
function evaluateOwnerCapCompliance(opts) {
  const notChecked = (reason) => ({
    status: 'NOT CHECKED', overCapOwners: [], starvedOwners: [], eligiblePendingCount: 0, reason,
  });
  if (!opts || typeof opts !== 'object') return notChecked('options object is required');
  const { activeJobs, pendingJobs, perOwnerCap = DEFAULT_PER_OWNER_CAP } = opts;
  if (!Array.isArray(activeJobs) || !Array.isArray(pendingJobs)) {
    return notChecked('activeJobs and pendingJobs must be arrays');
  }
  if (!Number.isInteger(perOwnerCap) || perOwnerCap < MIN_PER_OWNER_CAP || perOwnerCap > MAX_PER_OWNER_CAP) {
    return notChecked(`perOwnerCap must be an integer between ${MIN_PER_OWNER_CAP} and ${MAX_PER_OWNER_CAP}`);
  }
  const activeByOwner = countByOwner(activeJobs, RUNNING_STATUSES);
  const pendingByOwner = countByOwner(pendingJobs, PENDING_STATUSES);
  if (!activeByOwner || !pendingByOwner) return notChecked('one or more queue rows lacked a resolvable owner');
  const overCapOwners = [];
  let hasCappedOwner = false;
  for (const [owner, activeCount] of Array.from(activeByOwner.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    if (activeCount >= perOwnerCap) hasCappedOwner = true;
    if (activeCount > perOwnerCap) {
      overCapOwners.push({ owner, activeCount, cap: perOwnerCap, excess: activeCount - perOwnerCap });
    }
  }
  const starvedOwners = [];
  let eligiblePendingCount = 0;
  for (const [owner, pendingCount] of Array.from(pendingByOwner.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    const activeCount = activeByOwner.get(owner) || 0;
    if (activeCount < perOwnerCap) eligiblePendingCount += pendingCount;
    if (hasCappedOwner && activeCount === 0 && pendingCount > 0) {
      starvedOwners.push({ owner, activeCount, pendingCount });
    }
  }
  return { status: overCapOwners.length > 0 ? 'BLOCKED' : 'PASSED', overCapOwners, starvedOwners, eligiblePendingCount };
}

function compareCandidates(a, b, running, lastStarted) {
  const runDiff = (running.get(a.owner) || 0) - (running.get(b.owner) || 0);
  if (runDiff !== 0) return runDiff;
  const lastA = lastStarted.has(a.owner) ? lastStarted.get(a.owner) : null;
  const lastB = lastStarted.has(b.owner) ? lastStarted.get(b.owner) : null;
  if (lastA === null && lastB !== null) return -1;
  if (lastA !== null && lastB === null) return 1;
  if (lastA !== null && lastB !== null && lastA !== lastB) return lastA - lastB;
  if (a.createdMs !== b.createdMs) return a.createdMs - b.createdMs;
  if (typeof a.idKey === 'number' && typeof b.idKey === 'number') return a.idKey - b.idKey;
  return String(a.idKey).localeCompare(String(b.idKey));
}

function normalizePending(pendingJobs) {
  return pendingJobs.map((job, idx) => {
    if (!job || typeof job !== 'object') throw new Error(`pendingJobs[${idx}] must be an object`);
    const owner = extractOwner(job);
    if (!owner) throw new Error(`pendingJobs[${idx}] lacks a resolvable owner`);
    const createdMs = toTimestampMs(job.created_at ?? job.createdAt) ?? idx;
    const idKey = typeof job.id === 'number' && Number.isFinite(job.id)
      ? job.id
      : (job.id !== undefined && job.id !== null ? String(job.id) : idx);
    return { job, owner, createdMs, idKey };
  });
}

/** Deterministic reference planner simulating round-robin claiming under `perOwnerCap`. */
function planFairDrainOrder(opts) {
  if (!opts || typeof opts !== 'object' || !Array.isArray(opts.pendingJobs)) {
    throw new Error('planFairDrainOrder requires { pendingJobs: Array }');
  }
  const perOwnerCap = assertIntInRange(
    opts.perOwnerCap === undefined ? DEFAULT_PER_OWNER_CAP : opts.perOwnerCap,
    MIN_PER_OWNER_CAP, MAX_PER_OWNER_CAP, 'perOwnerCap',
  );
  const batchSize = assertIntInRange(
    opts.batchSize === undefined ? DEFAULT_BATCH_SIZE : opts.batchSize,
    1, MAX_BATCH_SIZE, 'batchSize',
  );
  const running = toOwnerMap(opts.activeByOwner, (v) => (Number.isInteger(v) && v >= 0 ? v : 0));
  const lastStarted = toOwnerMap(opts.lastStartedByOwner, toTimestampMs);
  let logicalClock = 1;
  for (const ts of lastStarted.values()) {
    if (ts !== null && ts >= logicalClock) logicalClock = ts + 1;
  }
  const remaining = normalizePending(opts.pendingJobs);
  const claimed = [];
  for (let step = 0; step < batchSize; step += 1) {
    let bestIdx = -1;
    for (let i = 0; i < remaining.length; i += 1) {
      if ((running.get(remaining[i].owner) || 0) >= perOwnerCap) continue;
      if (bestIdx === -1 || compareCandidates(remaining[i], remaining[bestIdx], running, lastStarted) < 0) {
        bestIdx = i;
      }
    }
    if (bestIdx === -1) break;
    const [picked] = remaining.splice(bestIdx, 1);
    claimed.push(picked.job);
    running.set(picked.owner, (running.get(picked.owner) || 0) + 1);
    lastStarted.set(picked.owner, logicalClock);
    logicalClock += 1;
  }
  return { claimed, deferredCount: remaining.length, activeByOwner: Object.fromEntries(running.entries()) };
}

module.exports = {
  DEFAULT_TABLE_NAME,
  DEFAULT_PER_OWNER_CAP,
  MIN_PER_OWNER_CAP,
  MAX_PER_OWNER_CAP,
  DEFAULT_LEASE_SECONDS,
  MIN_LEASE_SECONDS,
  MAX_LEASE_SECONDS,
  extractOwner,
  buildOwnerFairClaimQuery,
  evaluateOwnerCapCompliance,
  planFairDrainOrder,
};
