'use strict';

/**
 * Per-tenant fairness scheduler and three-state quota evaluator (GT-S.22 / GT-F.122).
 * Enforces global + per-tenant caps, least-recently-served round-robin claiming,
 * fail-closed three-state quota verdicts, and deterministic FIFO-vs-fair p95 simulation.
 */

const DEFAULT_GLOBAL_CONCURRENCY = 4;
const DEFAULT_PER_TENANT_CAP = 2;
const DEFAULT_DURATION_MS = 1000;

function readMetric(source, key) {
  if (!source) return { present: false, value: 0 };
  if (source instanceof Map) {
    if (!source.has(key)) return { present: false, value: 0 };
    const value = Number(source.get(key));
    return { present: true, value: Number.isFinite(value) ? value : 0 };
  }
  if (typeof source === 'object' && Object.prototype.hasOwnProperty.call(source, key)) {
    const value = Number(source[key]);
    return { present: true, value: Number.isFinite(value) ? value : 0 };
  }
  return { present: false, value: 0 };
}

function sumActiveCounts(activeCountByTenant) {
  if (!activeCountByTenant) return 0;
  const values = activeCountByTenant instanceof Map
    ? [...activeCountByTenant.values()]
    : (typeof activeCountByTenant === 'object' ? Object.values(activeCountByTenant) : []);
  return values.reduce((acc, raw) => (Number.isFinite(Number(raw)) && Number(raw) > 0 ? acc + Number(raw) : acc), 0);
}

function resolveTenantId(job) {
  if (!job || typeof job !== 'object') return null;
  const raw = job.tenantId ?? job.tenant ?? job.owner ?? job.ownerId;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeQueuedAt(job) {
  const n = Number(job && job.queuedAt);
  return Number.isFinite(n) ? n : 0;
}

function groupOldestByTenant(pendingJobs) {
  const byTenant = new Map();
  for (let idx = 0; idx < pendingJobs.length; idx += 1) {
    const job = pendingJobs[idx];
    const tenant = resolveTenantId(job);
    if (!tenant) continue;
    const queuedAt = normalizeQueuedAt(job);
    const existing = byTenant.get(tenant);
    if (!existing || queuedAt < existing.queuedAt) {
      byTenant.set(tenant, { tenant, job, queuedAt, index: idx });
    }
  }
  return byTenant;
}

function compareFairCandidates(a, b) {
  if (a.lastClaimed !== b.lastClaimed) return a.lastClaimed - b.lastClaimed;
  if (a.queuedAt !== b.queuedAt) return a.queuedAt - b.queuedAt;
  if (a.activeCount !== b.activeCount) return a.activeCount - b.activeCount;
  return a.tenant < b.tenant ? -1 : (a.tenant > b.tenant ? 1 : 0);
}

/** Select next claimable job enforcing global cap, per-tenant cap, and round-robin order. */
function selectNextFairJob({
  pendingJobs = [],
  activeCountByTenant = {},
  lastClaimedAtByTenant = {},
  globalConcurrency = DEFAULT_GLOBAL_CONCURRENCY,
  perTenantCap = DEFAULT_PER_TENANT_CAP,
} = {}) {
  if (!Array.isArray(pendingJobs) || pendingJobs.length === 0) {
    return { job: null, tenant: null, deferredByCap: [], reason: 'no_pending_jobs' };
  }
  const gCap = Number(globalConcurrency);
  const tCap = Number(perTenantCap);
  if (!Number.isFinite(gCap) || gCap <= 0 || sumActiveCounts(activeCountByTenant) >= gCap) {
    return { job: null, tenant: null, deferredByCap: [], reason: 'global_concurrency_exhausted' };
  }
  const oldestByTenant = groupOldestByTenant(pendingJobs);
  if (oldestByTenant.size === 0) {
    return { job: null, tenant: null, deferredByCap: [], reason: 'no_valid_pending_jobs' };
  }
  const eligible = [];
  const deferredByCap = [];
  for (const entry of oldestByTenant.values()) {
    const active = Math.max(0, readMetric(activeCountByTenant, entry.tenant).value);
    if (!Number.isFinite(tCap) || tCap <= 0 || active >= tCap) {
      deferredByCap.push(entry.tenant);
      continue;
    }
    const last = readMetric(lastClaimedAtByTenant, entry.tenant);
    eligible.push({ ...entry, activeCount: active, lastClaimed: last.present ? last.value : Number.NEGATIVE_INFINITY });
  }
  deferredByCap.sort();
  if (eligible.length === 0) {
    return { job: null, tenant: null, deferredByCap, reason: 'all_pending_tenants_at_cap' };
  }
  eligible.sort(compareFairCandidates);
  return { job: eligible[0].job, tenant: eligible[0].tenant, deferredByCap, reason: 'selected' };
}

/** Fail-closed three-state daily quota evaluation (ok / quota_exceeded / not_checked). */
function evaluateTenantQuota({ tenantId, usageToday, dailyLimit, storeReadable = true } = {}) {
  const tenant = typeof tenantId === 'string' && tenantId.trim().length > 0 ? tenantId.trim() : null;
  if (!tenant) {
    return { allowed: false, status: 'not_checked', checked: false, tenantId: null, remaining: null, reason: 'invalid_tenant_id' };
  }
  if (storeReadable !== true) {
    return { allowed: false, status: 'not_checked', checked: false, tenantId: tenant, remaining: null, reason: 'quota_store_unreadable' };
  }
  const usage = Number(usageToday);
  const limit = Number(dailyLimit);
  if (!Number.isFinite(usage) || !Number.isFinite(limit) || usage < 0 || limit < 0) {
    return { allowed: false, status: 'not_checked', checked: false, tenantId: tenant, remaining: null, reason: 'invalid_quota_metrics' };
  }
  if (usage >= limit) {
    return { allowed: false, status: 'quota_exceeded', checked: true, tenantId: tenant, remaining: 0, reason: 'daily_quota_exceeded' };
  }
  return { allowed: true, status: 'ok', checked: true, tenantId: tenant, remaining: limit - usage, reason: 'within_quota' };
}

function computePercentile(sortedValues, percentile) {
  if (sortedValues.length === 0) return 0;
  const rank = Math.ceil((percentile / 100) * sortedValues.length) - 1;
  return sortedValues[Math.max(0, Math.min(sortedValues.length - 1, rank))];
}

function summarizeWaits(waitsByTenant) {
  const byTenant = {};
  for (const tenant of [...waitsByTenant.keys()].sort()) {
    const sorted = [...waitsByTenant.get(tenant)].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    byTenant[tenant] = {
      count: sorted.length,
      p50WaitMs: computePercentile(sorted, 50),
      p95WaitMs: computePercentile(sorted, 95),
      maxWaitMs: sorted[sorted.length - 1] || 0,
      avgWaitMs: sorted.length > 0 ? Math.round((sum / sorted.length) * 100) / 100 : 0,
    };
  }
  return byTenant;
}

function pickSimulatedJob(mode, pending, activeCounts, lastClaimed, gCap, tCap) {
  if (mode === 'fifo') return pending[0] ? { job: pending[0], tenant: pending[0].tenantId } : null;
  const res = selectNextFairJob({
    pendingJobs: pending,
    activeCountByTenant: activeCounts,
    lastClaimedAtByTenant: lastClaimed,
    globalConcurrency: gCap,
    perTenantCap: tCap,
  });
  return res.job ? { job: res.job, tenant: res.tenant } : null;
}

function completeFinishedJobs(running, activeCounts, now) {
  const stillRunning = [];
  let finished = 0;
  for (const active of running) {
    if (active.finishAt <= now) {
      activeCounts[active.tenantId] = Math.max(0, (activeCounts[active.tenantId] || 0) - 1);
      finished += 1;
    } else {
      stillRunning.push(active);
    }
  }
  return { stillRunning, finished };
}

function runDiscreteSimulation(normalizedJobs, mode, gCap, tCap) {
  const waitsByTenant = new Map();
  if (normalizedJobs.length === 0) return { byTenant: {}, completedCount: 0, totalDurationMs: 0 };
  const activeCounts = Object.create(null);
  const lastClaimed = Object.create(null);
  const pending = [];
  let running = [];
  let cursor = 0;
  let claimSeq = 0;
  let completedCount = 0;
  let now = normalizedJobs[0].queuedAt;
  const startAt = now;

  while (cursor < normalizedJobs.length || pending.length > 0 || running.length > 0) {
    while (cursor < normalizedJobs.length && normalizedJobs[cursor].queuedAt <= now) {
      pending.push(normalizedJobs[cursor]);
      cursor += 1;
    }
    const step = completeFinishedJobs(running, activeCounts, now);
    running = step.stillRunning;
    completedCount += step.finished;
    while (running.length < gCap && pending.length > 0) {
      const picked = pickSimulatedJob(mode, pending, activeCounts, lastClaimed, gCap, tCap);
      if (!picked) break;
      pending.splice(pending.indexOf(picked.job), 1);
      if (!waitsByTenant.has(picked.tenant)) waitsByTenant.set(picked.tenant, []);
      waitsByTenant.get(picked.tenant).push(now - picked.job.queuedAt);
      activeCounts[picked.tenant] = (activeCounts[picked.tenant] || 0) + 1;
      claimSeq += 1;
      lastClaimed[picked.tenant] = claimSeq;
      running.push({ tenantId: picked.tenant, finishAt: now + picked.job.durationMs });
    }
    const nextArrival = cursor < normalizedJobs.length ? normalizedJobs[cursor].queuedAt : Infinity;
    const nextFinish = running.reduce((min, r) => (r.finishAt < min ? r.finishAt : min), Infinity);
    const nextTime = Math.min(nextArrival, nextFinish);
    if (!Number.isFinite(nextTime)) break;
    now = nextTime;
  }
  return { byTenant: summarizeWaits(waitsByTenant), completedCount, totalDurationMs: now - startAt };
}

/** Deterministic discrete-event simulation comparing FIFO vs fair p95 claim waits. */
function simulateFairnessP95({
  jobs = [],
  globalConcurrency = DEFAULT_GLOBAL_CONCURRENCY,
  perTenantCap = DEFAULT_PER_TENANT_CAP,
  avgDurationMs = DEFAULT_DURATION_MS,
} = {}) {
  const gCap = Math.max(1, Math.floor(Number(globalConcurrency) || DEFAULT_GLOBAL_CONCURRENCY));
  const tCap = Math.max(1, Math.min(gCap, Math.floor(Number(perTenantCap) || DEFAULT_PER_TENANT_CAP)));
  const defaultDur = Number(avgDurationMs) > 0 ? Number(avgDurationMs) : DEFAULT_DURATION_MS;
  const normalized = [];
  if (Array.isArray(jobs)) {
    for (let i = 0; i < jobs.length; i += 1) {
      const tenantId = resolveTenantId(jobs[i]);
      if (!tenantId) continue;
      const dur = Number(jobs[i].durationMs);
      normalized.push({
        id: jobs[i].id ?? `job-${i}`,
        tenantId,
        queuedAt: normalizeQueuedAt(jobs[i]),
        durationMs: Number.isFinite(dur) && dur > 0 ? dur : defaultDur,
        seq: i,
      });
    }
  }
  normalized.sort((a, b) => (a.queuedAt !== b.queuedAt ? a.queuedAt - b.queuedAt : a.seq - b.seq));
  return {
    fifo: runDiscreteSimulation(normalized, 'fifo', gCap, tCap),
    fair: runDiscreteSimulation(normalized, 'fair', gCap, tCap),
    config: { globalConcurrency: gCap, perTenantCap: tCap, avgDurationMs: defaultDur },
  };
}

module.exports = {
  DEFAULT_GLOBAL_CONCURRENCY, DEFAULT_PER_TENANT_CAP, DEFAULT_DURATION_MS,
  selectNextFairJob, evaluateTenantQuota, simulateFairnessP95,
};
