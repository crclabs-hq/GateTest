'use strict';

/**
 * Atomic pre-call AI spend reservation and post-call settlement ledger.
 *
 * Aligns with `website/app/lib/server-spend-guard.js` fail-closed daily
 * ceiling semantics while closing the check-then-act concurrency race:
 * callers reserve an estimated spend in integer cents BEFORE an AI call
 * executes and settle with actual spend (or release on failure) AFTER.
 */

const DEFAULT_RESERVATION_TTL_MS = 300000;
const DAY_MS = 86400000;
const MAX_CLOSED_HISTORY = 10000;
const MAX_SETTLED_DAYS = 7;

const STATUS = Object.freeze({
  PASSED: 'PASSED',
  BLOCKED: 'BLOCKED',
  NOT_CHECKED: 'NOT CHECKED',
});

const isPositiveInt = (v) => typeof v === 'number' && Number.isInteger(v) && v > 0;
const isNonNegativeInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const utcDayKey = (nowMs) => Math.floor(nowMs / DAY_MS);

function normalizeText(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveNowMs(now) {
  if (now === undefined) return Date.now();
  if (now instanceof Date) {
    const ms = now.getTime();
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  }
  return typeof now === 'number' && Number.isFinite(now) && now >= 0 ? now : null;
}

function validateConfig(opts) {
  if (!opts || typeof opts !== 'object') {
    return { valid: false, reason: 'invalid-ledger-config' };
  }
  const { dailyCapCents, maxSingleReservationCents, reservationTtlMs = DEFAULT_RESERVATION_TTL_MS } = opts;
  if (!isPositiveInt(dailyCapCents)) return { valid: false, reason: 'invalid-daily-cap' };
  const singleCap = maxSingleReservationCents === undefined ? dailyCapCents : maxSingleReservationCents;
  if (!isPositiveInt(singleCap)) return { valid: false, reason: 'invalid-max-single-reservation' };
  if (!isPositiveInt(reservationTtlMs)) return { valid: false, reason: 'invalid-reservation-ttl' };
  return { valid: true, dailyCapCents, maxSingleReservationCents: singleCap, reservationTtlMs };
}

function closedStateReason(prior) {
  if (!prior) return 'reservation-not-found';
  if (prior.state === 'settled') return 'already-settled';
  if (prior.state === 'released') return 'already-released';
  return 'reservation-expired';
}

function recordClosed(state, id, entry) {
  state.closed.set(id, entry);
  if (state.closed.size > MAX_CLOSED_HISTORY) {
    state.closed.delete(state.closed.keys().next().value);
  }
}

function expireStale(state, nowMs) {
  for (const [id, rec] of state.active.entries()) {
    if (nowMs >= rec.expiresAtMs) {
      state.active.delete(id);
      recordClosed(state, id, { ...rec, state: 'expired', closedAtMs: nowMs });
    }
  }
}

function totalsFor(state, nowMs) {
  const dayKey = utcDayKey(nowMs);
  const settledCents = state.settledByDay.get(dayKey) || 0;
  let activeReservedCents = 0;
  for (const rec of state.active.values()) activeReservedCents += rec.estimatedCents;
  const remainingCents = Math.max(0, state.config.dailyCapCents - settledCents - activeReservedCents);
  return { dayKey, settledCents, activeReservedCents, remainingCents };
}

function checkGuards(state, now) {
  if (!state.config.valid) {
    return { ok: false, status: STATUS.NOT_CHECKED, reason: state.config.reason };
  }
  const nowMs = resolveNowMs(now);
  if (nowMs === null) return { ok: false, status: STATUS.NOT_CHECKED, reason: 'invalid-clock' };
  return { ok: true, nowMs };
}

function reserveExisting(state, id, tenant, estimatedCents, nowMs) {
  const existing = state.active.get(id);
  if (existing.estimatedCents !== estimatedCents || existing.tenantId !== tenant) {
    return { allowed: false, status: STATUS.BLOCKED, reason: 'request-id-conflict', requestId: id };
  }
  const { remainingCents } = totalsFor(state, nowMs);
  return {
    allowed: true, status: STATUS.PASSED, idempotent: true, requestId: id,
    tenantId: existing.tenantId, estimatedCents: existing.estimatedCents,
    expiresAtMs: existing.expiresAtMs, remainingCents,
  };
}

function doReserve(state, args) {
  const params = args && typeof args === 'object' ? args : {};
  const guard = checkGuards(state, params.now);
  if (!guard.ok) return { allowed: false, status: guard.status, reason: guard.reason };
  const id = normalizeText(params.requestId);
  if (!id) return { allowed: false, status: STATUS.BLOCKED, reason: 'invalid-request-id' };
  const tenant = params.tenantId === undefined ? 'default' : normalizeText(params.tenantId);
  if (!tenant) return { allowed: false, status: STATUS.BLOCKED, reason: 'invalid-tenant-id', requestId: id };
  const { estimatedCents } = params;
  if (!isPositiveInt(estimatedCents)) {
    return { allowed: false, status: STATUS.BLOCKED, reason: 'invalid-estimated-cents', requestId: id };
  }
  expireStale(state, guard.nowMs);
  if (state.active.has(id)) return reserveExisting(state, id, tenant, estimatedCents, guard.nowMs);
  if (state.closed.has(id)) {
    return {
      allowed: false, status: STATUS.BLOCKED, reason: 'request-already-closed',
      priorState: state.closed.get(id).state, requestId: id,
    };
  }
  if (estimatedCents > state.config.maxSingleReservationCents) {
    return {
      allowed: false, status: STATUS.BLOCKED, reason: 'single-reservation-cap-exceeded',
      requestId: id, maxSingleReservationCents: state.config.maxSingleReservationCents,
    };
  }
  const { dayKey, settledCents, activeReservedCents, remainingCents } = totalsFor(state, guard.nowMs);
  if (settledCents + activeReservedCents + estimatedCents > state.config.dailyCapCents) {
    return {
      allowed: false, status: STATUS.BLOCKED, reason: 'daily-cap-exceeded',
      requestId: id, remainingCents, dailyCapCents: state.config.dailyCapCents,
    };
  }
  const expiresAtMs = guard.nowMs + state.config.reservationTtlMs;
  state.active.set(id, {
    requestId: id, tenantId: tenant, estimatedCents, createdAtMs: guard.nowMs, expiresAtMs, dayKey,
  });
  const nextRemaining = Math.max(0, state.config.dailyCapCents - settledCents - activeReservedCents - estimatedCents);
  return {
    allowed: true, status: STATUS.PASSED, idempotent: false, requestId: id,
    tenantId: tenant, estimatedCents, expiresAtMs, remainingCents: nextRemaining,
  };
}

function doSettle(state, args) {
  const params = args && typeof args === 'object' ? args : {};
  const guard = checkGuards(state, params.now);
  if (!guard.ok) return { settled: false, status: guard.status, reason: guard.reason };
  const id = normalizeText(params.requestId);
  if (!id) return { settled: false, status: STATUS.BLOCKED, reason: 'invalid-request-id' };
  const { actualCents } = params;
  if (!isNonNegativeInt(actualCents)) {
    return { settled: false, status: STATUS.BLOCKED, reason: 'invalid-actual-cents', requestId: id };
  }
  expireStale(state, guard.nowMs);
  if (!state.active.has(id)) {
    const prior = state.closed.get(id);
    const reason = closedStateReason(prior);
    if (prior && prior.state === 'settled') {
      return {
        settled: false, status: STATUS.BLOCKED, reason, alreadySettled: true, requestId: id,
        estimatedCents: prior.estimatedCents, actualCents: prior.actualCents, varianceCents: prior.varianceCents,
      };
    }
    return { settled: false, status: STATUS.BLOCKED, reason, requestId: id };
  }
  const rec = state.active.get(id);
  state.active.delete(id);
  const dayKey = utcDayKey(guard.nowMs);
  state.settledByDay.set(dayKey, (state.settledByDay.get(dayKey) || 0) + actualCents);
  for (const day of state.settledByDay.keys()) {
    if (day < dayKey - MAX_SETTLED_DAYS) state.settledByDay.delete(day);
  }
  const varianceCents = actualCents - rec.estimatedCents;
  const releasedHeadroomCents = Math.max(0, rec.estimatedCents - actualCents);
  recordClosed(state, id, { ...rec, state: 'settled', actualCents, varianceCents, closedAtMs: guard.nowMs });
  const { remainingCents } = totalsFor(state, guard.nowMs);
  return {
    settled: true, status: STATUS.PASSED, requestId: id, tenantId: rec.tenantId,
    estimatedCents: rec.estimatedCents, actualCents, varianceCents, releasedHeadroomCents, remainingCents,
  };
}

function doRelease(state, args) {
  const params = args && typeof args === 'object' ? args : {};
  const guard = checkGuards(state, params.now);
  if (!guard.ok) return { released: false, status: guard.status, reason: guard.reason };
  const id = normalizeText(params.requestId);
  if (!id) return { released: false, status: STATUS.BLOCKED, reason: 'invalid-request-id' };
  expireStale(state, guard.nowMs);
  if (!state.active.has(id)) {
    return { released: false, status: STATUS.BLOCKED, reason: closedStateReason(state.closed.get(id)), requestId: id };
  }
  const rec = state.active.get(id);
  state.active.delete(id);
  const releaseReason = normalizeText(params.reason) || 'call-aborted';
  recordClosed(state, id, { ...rec, state: 'released', releaseReason, closedAtMs: guard.nowMs });
  const { remainingCents } = totalsFor(state, guard.nowMs);
  return {
    released: true, status: STATUS.PASSED, requestId: id, tenantId: rec.tenantId,
    releasedCents: rec.estimatedCents, reason: releaseReason, remainingCents,
  };
}

function doSnapshot(state, args) {
  const params = args && typeof args === 'object' ? args : {};
  const guard = checkGuards(state, params.now);
  if (!guard.ok) {
    return {
      status: guard.status, reason: guard.reason,
      dailyCapCents: state.config.valid ? state.config.dailyCapCents : null,
      settledCents: 0, activeReservedCents: 0, remainingCents: 0, activeReservations: [],
    };
  }
  expireStale(state, guard.nowMs);
  const { settledCents, activeReservedCents, remainingCents } = totalsFor(state, guard.nowMs);
  const activeReservations = Array.from(state.active.values(), (r) => ({
    requestId: r.requestId, tenantId: r.tenantId, estimatedCents: r.estimatedCents,
    createdAtMs: r.createdAtMs, expiresAtMs: r.expiresAtMs,
  }));
  return {
    status: STATUS.PASSED, dailyCapCents: state.config.dailyCapCents,
    settledCents, activeReservedCents, remainingCents, activeReservations,
  };
}

function createSpendReservationLedger(options = {}) {
  const state = {
    config: validateConfig(options),
    active: new Map(),
    closed: new Map(),
    settledByDay: new Map(),
  };
  return Object.freeze({
    reserve: (args) => doReserve(state, args),
    settle: (args) => doSettle(state, args),
    release: (args) => doRelease(state, args),
    snapshot: (args) => doSnapshot(state, args),
  });
}

module.exports = {
  DEFAULT_RESERVATION_TTL_MS,
  STATUS,
  createSpendReservationLedger,
};
