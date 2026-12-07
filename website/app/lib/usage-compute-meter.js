'use strict';

/**
 * GT-4.6 — Usage-ledger compute metering adapter (wall clock x assigned size).
 * Reuses canonical tier specs and compute-unit derivation from
 * `src/core/compute-metering-tier.js` (single source of truth; no duplicate math).
 */

const {
  COMPUTE_SIZE_TIERS,
  assignScanComputeTier,
  buildComputeUsageEvent,
} = require('../../../src/core/compute-metering-tier');

const COMPUTE_METERING_SCHEMA_VERSION = 15;

function round4(n) {
  const rounded = Math.round((Number(n) + Number.EPSILON) * 1e4) / 1e4;
  return rounded === 0 ? 0 : rounded;
}

function normalizeAssignedSize(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const key = typeof raw === 'string'
    ? raw.trim().toLowerCase()
    : (raw && typeof raw === 'object' && typeof raw.size === 'string' ? raw.size.trim().toLowerCase() : null);
  if (!key || !Object.prototype.hasOwnProperty.call(COMPUTE_SIZE_TIERS, key)) {
    throw new RangeError(`invalid assignedSize: ${String(raw)}`);
  }
  return key;
}

function normalizeDurationMs(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isFinite(n) || n < 0) {
    throw new RangeError(`invalid durationMs: ${String(raw)}`);
  }
  return Math.round(n);
}

/**
 * Derive `{ duration_ms, assigned_size, compute_units }` for a usage event.
 * Unprovided fields stay `null` (honestly unmeasured — never fake zero).
 */
function resolveComputeMetrics(event, accountKey) {
  const rawSize = event.assignedSize !== undefined ? event.assignedSize : event.sizeTier;
  const assignedSize = normalizeAssignedSize(rawSize);
  const durationMs = normalizeDurationMs(event.durationMs);
  if (durationMs === null && assignedSize === null) {
    return { duration_ms: null, assigned_size: null, compute_units: null };
  }
  if (durationMs !== null && assignedSize !== null) {
    const built = buildComputeUsageEvent({
      scanId: typeof event.scanId === 'string' && event.scanId.trim() ? event.scanId.trim().slice(0, 80) : 'usage-event',
      tenantId: accountKey || 'unattributed',
      tier: assignedSize,
      durationMs,
      cpuMs: 0,
      peakRssMb: 0,
      exitStatus: 'PASSED',
    });
    if (built.status !== 'PASSED' || !built.event) {
      throw new RangeError(built.reason || 'invalid compute metering metrics');
    }
    return {
      duration_ms: built.event.duration_ms,
      assigned_size: built.event.assigned_size,
      compute_units: built.event.compute_units,
    };
  }
  return { duration_ms: durationMs, assigned_size: assignedSize, compute_units: null };
}

function initComputeTotals() {
  return { measuredEvents: 0, durationEvents: 0, durationMs: 0, unitsScaled: 0 };
}

function accumulateComputeRow(acc, row) {
  if (row.compute_measured_events != null) {
    const m = Math.max(0, Math.round(Number(row.compute_measured_events) || 0));
    if (m > 0) {
      acc.measuredEvents += m;
      if (row.compute_units != null && Number.isFinite(Number(row.compute_units))) {
        acc.unitsScaled += Math.round(Math.max(0, Number(row.compute_units)) * 1e4);
      }
    }
    if (row.duration_ms != null && Number.isFinite(Number(row.duration_ms))) {
      acc.durationEvents += Math.max(m, 1);
      acc.durationMs += Math.max(0, Math.round(Number(row.duration_ms)));
    }
    return;
  }
  if (row.compute_units != null && Number.isFinite(Number(row.compute_units))) {
    acc.measuredEvents += 1;
    acc.unitsScaled += Math.round(Math.max(0, Number(row.compute_units)) * 1e4);
  }
  if (row.duration_ms != null && Number.isFinite(Number(row.duration_ms))) {
    acc.durationEvents += 1;
    acc.durationMs += Math.max(0, Math.round(Number(row.duration_ms)));
  }
}

function finalizeComputeTotals(acc, totalEvents) {
  const computeMeasuredEvents = acc.measuredEvents;
  const computeUnits = computeMeasuredEvents > 0 ? round4(acc.unitsScaled / 1e4) : null;
  const computeDurationMs = acc.durationEvents > 0 ? acc.durationMs : null;
  let computeStatus = 'unmeasured';
  if (computeMeasuredEvents > 0) {
    computeStatus = computeMeasuredEvents >= totalEvents ? 'measured' : 'partial';
  }
  return { computeMeasuredEvents, computeUnits, computeDurationMs, computeStatus };
}

module.exports = {
  COMPUTE_METERING_SCHEMA_VERSION,
  COMPUTE_SIZE_TIERS,
  assignScanComputeTier,
  resolveComputeMetrics,
  initComputeTotals,
  accumulateComputeRow,
  finalizeComputeTotals,
};
