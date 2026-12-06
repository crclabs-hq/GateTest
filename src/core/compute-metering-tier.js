'use strict';

/**
 * GT-4.6 — Per-scan compute size-tier classifier, usage_events normalizer,
 * and per-tenant compute duration/unit rollup (R4: wall clock x assigned size).
 * Three-state honesty: PASSED | BLOCKED | NOT CHECKED.
 */

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const PLATFORM_LIMITS = Object.freeze({ maxFiles: 50000, maxBytes: GIB });

const COMPUTE_SIZE_TIERS = Object.freeze({
  small: Object.freeze({ size: 'small', vcpu: 1, memoryMb: 1024, timeoutMs: 180000, unitWeight: 1, maxFiles: 500, maxBytes: 25 * MIB }),
  medium: Object.freeze({ size: 'medium', vcpu: 2, memoryMb: 2048, timeoutMs: 360000, unitWeight: 2, maxFiles: 5000, maxBytes: 150 * MIB }),
  large: Object.freeze({ size: 'large', vcpu: 4, memoryMb: 4096, timeoutMs: 600000, unitWeight: 4, maxFiles: 20000, maxBytes: 500 * MIB }),
  xl: Object.freeze({ size: 'xl', vcpu: 8, memoryMb: 8192, timeoutMs: 900000, unitWeight: 8, maxFiles: PLATFORM_LIMITS.maxFiles, maxBytes: PLATFORM_LIMITS.maxBytes }),
});

const TIER_ORDER = Object.freeze(['small', 'medium', 'large', 'xl']);
const VALID_EXIT_STATUSES = Object.freeze(['PASSED', 'BLOCKED', 'NOT CHECKED', 'TIMEOUT', 'ERROR']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonNegativeFinite = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

function resolveCanonicalTier(tierInput) {
  const key = typeof tierInput === 'string'
    ? tierInput.trim().toLowerCase()
    : (isPlainObject(tierInput) && typeof tierInput.size === 'string' ? tierInput.size.trim().toLowerCase() : null);
  return key && Object.prototype.hasOwnProperty.call(COMPUTE_SIZE_TIERS, key) ? COMPUTE_SIZE_TIERS[key] : null;
}

function cleanId(value, maxLen) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= maxLen ? trimmed : null;
}

function emptyTierBreakdown() {
  const breakdown = {};
  for (const size of TIER_ORDER) breakdown[size] = { count: 0, durationMs: 0, computeUnits: 0 };
  return breakdown;
}

function nearestRankPercentile(sortedAsc, percentile) {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((percentile / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

function assignScanComputeTier(input) {
  const fail = (reason) => ({ status: 'NOT CHECKED', size: null, tier: null, requiresBrowser: false, reason });
  if (!isPlainObject(input)) return fail('input must be a plain object');
  const { fileCount, totalBytes, requiresBrowser = false } = input;
  if (!Number.isInteger(fileCount) || fileCount < 0) return fail('fileCount must be a non-negative integer');
  if (!isNonNegativeFinite(totalBytes)) return fail('totalBytes must be a non-negative finite number');
  if (typeof requiresBrowser !== 'boolean') return fail('requiresBrowser must be a boolean');
  if (fileCount > PLATFORM_LIMITS.maxFiles || totalBytes > PLATFORM_LIMITS.maxBytes) {
    return {
      status: 'BLOCKED',
      size: null,
      tier: null,
      requiresBrowser,
      limits: PLATFORM_LIMITS,
      reason: `repository exceeds platform ceiling (files=${fileCount}/${PLATFORM_LIMITS.maxFiles}, bytes=${totalBytes}/${PLATFORM_LIMITS.maxBytes})`,
    };
  }
  let chosen = COMPUTE_SIZE_TIERS.xl;
  for (const key of TIER_ORDER) {
    const candidate = COMPUTE_SIZE_TIERS[key];
    if (fileCount <= candidate.maxFiles && totalBytes <= candidate.maxBytes) {
      chosen = candidate;
      break;
    }
  }
  if (requiresBrowser && chosen.size === 'small') chosen = COMPUTE_SIZE_TIERS.medium;
  return { status: 'PASSED', size: chosen.size, tier: chosen, requiresBrowser, reason: null };
}

function buildComputeUsageEvent(input) {
  const reject = (reason) => ({ status: 'NOT CHECKED', event: null, runaway: false, reason });
  if (!isPlainObject(input)) return reject('input must be a plain object');

  const scanId = cleanId(input.scanId, 128);
  if (!scanId) return reject('scanId must be a non-empty string up to 128 chars');
  const tenantId = cleanId(input.tenantId, 160);
  if (!tenantId) return reject('tenantId must be a non-empty string up to 160 chars');
  const tier = resolveCanonicalTier(input.tier);
  if (!tier) return reject('tier must match a canonical compute size tier');
  if (!isNonNegativeFinite(input.durationMs)) return reject('durationMs must be a non-negative finite number');
  if (!isNonNegativeFinite(input.cpuMs)) return reject('cpuMs must be a non-negative finite number');
  if (!isNonNegativeFinite(input.peakRssMb)) return reject('peakRssMb must be a non-negative finite number');

  const exitStatus = typeof input.exitStatus === 'string' ? input.exitStatus.trim() : '';
  if (!VALID_EXIT_STATUSES.includes(exitStatus)) return reject(`exitStatus must be one of ${VALID_EXIT_STATUSES.join(', ')}`);

  const durationMs = Math.round(input.durationMs);
  const computeUnits = roundTo((durationMs / 1000) * tier.unitWeight, 4);
  return {
    status: 'PASSED',
    event: {
      scan_id: scanId,
      tenant_id: tenantId,
      assigned_size: tier.size,
      duration_ms: durationMs,
      cpu_ms: Math.round(input.cpuMs),
      peak_rss_mb: roundTo(input.peakRssMb, 2),
      compute_units: computeUnits,
      exit_status: exitStatus,
    },
    runaway: durationMs > tier.timeoutMs,
    reason: null,
  };
}

function validateUsageEvent(ev) {
  if (!isPlainObject(ev)) return { ok: false, reason: 'event record must be a plain object' };
  const scanId = cleanId(ev.scan_id, 128);
  const tenantId = cleanId(ev.tenant_id, 160);
  const tier = resolveCanonicalTier(ev.assigned_size);
  if (!scanId || !tenantId || !tier) return { ok: false, reason: 'event missing valid scan_id, tenant_id, or assigned_size' };
  if (!isNonNegativeFinite(ev.duration_ms) || !isNonNegativeFinite(ev.compute_units)) {
    return { ok: false, reason: 'event has negative or non-finite duration_ms or compute_units' };
  }
  return { ok: true, scanId, tenantId, tier, durationMs: Math.round(ev.duration_ms), computeUnits: ev.compute_units };
}

function notCheckedSummary(monthlyUnitBudget, reason) {
  return {
    status: 'NOT CHECKED',
    tenantId: null,
    scanCount: 0,
    totalComputeUnits: 0,
    totalDurationMs: 0,
    p50DurationMs: 0,
    p95DurationMs: 0,
    tierBreakdown: emptyTierBreakdown(),
    monthlyUnitBudget: typeof monthlyUnitBudget === 'number' && Number.isFinite(monthlyUnitBudget) ? monthlyUnitBudget : null,
    utilizationPct: null,
    overBudget: false,
    runawayCount: 0,
    runawayScanIds: [],
    reasons: [reason],
  };
}

function accumulateEvents(events) {
  const tierBreakdown = emptyTierBreakdown();
  const durations = [];
  const runawayScanIds = [];
  let tenantId = null;
  let totalComputeUnits = 0;
  let totalDurationMs = 0;

  for (let i = 0; i < events.length; i += 1) {
    const check = validateUsageEvent(events[i]);
    if (!check.ok) return { error: `event[${i}] invalid (${check.reason})` };
    if (tenantId === null) tenantId = check.tenantId;
    else if (tenantId !== check.tenantId) return { error: `mixed tenant_id values in per-tenant rollup (${tenantId} vs ${check.tenantId})` };
    const bucket = tierBreakdown[check.tier.size];
    bucket.count += 1;
    bucket.durationMs += check.durationMs;
    bucket.computeUnits = roundTo(bucket.computeUnits + check.computeUnits, 4);
    totalComputeUnits += check.computeUnits;
    totalDurationMs += check.durationMs;
    durations.push(check.durationMs);
    if (check.durationMs > check.tier.timeoutMs) runawayScanIds.push(check.scanId);
  }
  durations.sort((a, b) => a - b);
  return { error: null, tenantId, tierBreakdown, durations, runawayScanIds, totalComputeUnits, totalDurationMs };
}

function summarizeTenantComputeUsage(events, options) {
  const budget = isPlainObject(options) ? options.monthlyUnitBudget : undefined;
  if (!Array.isArray(events)) return notCheckedSummary(budget, 'events must be an array');
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) {
    return notCheckedSummary(budget, 'monthlyUnitBudget must be a positive finite number');
  }
  const acc = accumulateEvents(events);
  if (acc.error) return notCheckedSummary(budget, acc.error);

  const roundedUnits = roundTo(acc.totalComputeUnits, 4);
  const utilizationPct = roundTo((roundedUnits / budget) * 100, 2);
  const overBudget = roundedUnits > budget;
  const reasons = [];
  if (overBudget) reasons.push(`compute usage ${roundedUnits} exceeds monthlyUnitBudget ${budget}`);
  if (acc.runawayScanIds.length > 0) reasons.push(`detected ${acc.runawayScanIds.length} runaway scan(s) exceeding tier timeout`);

  return {
    status: reasons.length > 0 ? 'BLOCKED' : 'PASSED',
    tenantId: acc.tenantId,
    scanCount: events.length,
    totalComputeUnits: roundedUnits,
    totalDurationMs: acc.totalDurationMs,
    p50DurationMs: nearestRankPercentile(acc.durations, 50),
    p95DurationMs: nearestRankPercentile(acc.durations, 95),
    tierBreakdown: acc.tierBreakdown,
    monthlyUnitBudget: budget,
    utilizationPct,
    overBudget,
    runawayCount: acc.runawayScanIds.length,
    runawayScanIds: acc.runawayScanIds,
    reasons,
  };
}

module.exports = {
  PLATFORM_LIMITS,
  COMPUTE_SIZE_TIERS,
  TIER_ORDER,
  VALID_EXIT_STATUSES,
  assignScanComputeTier,
  buildComputeUsageEvent,
  summarizeTenantComputeUsage,
};
