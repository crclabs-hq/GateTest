'use strict';

/**
 * GT-F.123 — Atomic pre-call AI spend reservation, settlement, and release.
 *
 * Closes the check-then-spend concurrency race in `server-spend-guard.js`:
 *   - PostgreSQL (`sql.transaction`): `pg_advisory_xact_lock` per UTC day,
 *     purges TTL-expired reservations, and conditionally inserts a
 *     `suite = 'reserve:<route>'` row in `usage_events` only when
 *     `spent + reserved + estimate <= ceiling`.
 *   - Fallback clients (no `.transaction`): per-client serialized async queue
 *     over an in-memory active map with identical TTL and fail-closed checks.
 */

const crypto = require('node:crypto');
const { DEFAULT_RESERVATION_TTL_MS } = require('../../../src/core/ai-spend-reservation');
const { usdFor } = require('../../../src/core/budget-tracker');

const RESERVE_SUITE_PREFIX = 'reserve:';
const memoryStates = new WeakMap();

function getMemoryState(sqlClient) {
  let state = memoryStates.get(sqlClient);
  if (!state) {
    state = { tail: Promise.resolve(), active: new Map() };
    memoryStates.set(sqlClient, state);
  }
  return state;
}

function serialize(sqlClient, fn) {
  const state = getMemoryState(sqlClient);
  const run = state.tail.then(fn, fn);
  state.tail = run.then(() => undefined, () => undefined);
  return run;
}

const formatReserveSuite = (route) => `${RESERVE_SUITE_PREFIX}${typeof route === 'string' && route.trim() ? route.trim() : 'call'}`.slice(0, 40);
const formatSettledSuite = (route) => (typeof route === 'string' && route.trim() ? route.trim().slice(0, 40) : null);
const makeReservationId = (requestId) => (typeof requestId === 'string' && requestId.trim() ? requestId.trim().slice(0, 64) : `res:${crypto.randomUUID()}`);

function resolveEstimatedMicros(opts, toMicros) {
  if (opts.estimatedMicros !== undefined) {
    const m = Number(opts.estimatedMicros);
    return Number.isInteger(m) && m > 0 ? m : null;
  }
  if (opts.estimatedUsd !== undefined) {
    const u = Number(opts.estimatedUsd);
    if (!Number.isFinite(u) || u <= 0) return null;
    const m = toMicros(u);
    return m > 0 ? m : null;
  }
  if (opts.model) {
    const inTok = Number(opts.estimatedInputTokens) > 0 ? Math.round(Number(opts.estimatedInputTokens)) : 0;
    const outTok = Number(opts.estimatedOutputTokens) > 0 ? Math.round(Number(opts.estimatedOutputTokens)) : 0;
    const m = toMicros(usdFor(opts.model, inTok, outTok));
    return m > 0 ? m : null;
  }
  return null;
}

function resolveTtlMs(raw) {
  if (raw === undefined) return DEFAULT_RESERVATION_TTL_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function purgeExpiredMemory(state, nowMs) {
  for (const [id, rec] of state.active.entries()) {
    if (nowMs >= rec.expiresAtMs) state.active.delete(id);
  }
}

function activeMemoryMicrosForDay(state, dayKey) {
  let sum = 0;
  for (const rec of state.active.values()) if (rec.dayKey === dayKey) sum += rec.micros;
  return sum;
}

const unreserved = (allowed, reason, ceilingMicros = null, spentMicros = 0, extra = {}) => ({
  allowed, reserved: false, reservationId: null, reservedMicros: 0, spentMicros, ceilingMicros, reason, ...extra,
});

function createSpendReservationHelpers(deps) {
  const {
    SERVER_ACCOUNT_KEY, SERVER_SURFACE, toMicros, parseCeilingUsd, tryDefaultSql,
    isPaidRun, recordUsage, summarizeUsage, ensureSchema, modelTierFor, startOfUtcDay,
  } = deps;

  async function reservePostgres(dbSql, p) {
    const lockKey = `gatetest:spend-reserve:${SERVER_ACCOUNT_KEY}:${p.dayStartIso.slice(0, 10)}`;
    const results = await dbSql.transaction((tx) => [
      tx`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`,
      tx`DELETE FROM usage_events WHERE account_key = ${SERVER_ACCOUNT_KEY}
          AND suite LIKE 'reserve:%' AND occurred_at < ${p.cutoffIso}::timestamptz`,
      tx`WITH existing AS (
          SELECT id, usd_estimated FROM usage_events
          WHERE account_key = ${SERVER_ACCOUNT_KEY} AND source_event_id = ${p.reservationId} LIMIT 1
        ), current_spend AS (
          SELECT COALESCE(SUM(usd_estimated), 0)::double precision AS spent_usd FROM usage_events
          WHERE account_key = ${SERVER_ACCOUNT_KEY}
            AND occurred_at >= ${p.dayStartIso}::timestamptz AND occurred_at <= ${p.nowIso}::timestamptz
        ), inserted AS (
          INSERT INTO usage_events (occurred_at, account_key, surface, suite, ai_calls, tokens_in, tokens_out,
             usd_estimated, key_owner, model_tier, scan_id, source_event_id)
          SELECT ${p.nowIso}::timestamptz, ${SERVER_ACCOUNT_KEY}, ${SERVER_SURFACE}, ${p.reserveSuite},
            0, 0, 0, ${p.estimatedUsd}, 'gatetest', ${p.modelTier}, ${p.routeTag}, ${p.reservationId}
          FROM current_spend
          WHERE NOT EXISTS (SELECT 1 FROM existing)
            AND ROUND(current_spend.spent_usd * 1000000)::bigint + ${p.estimatedMicros}::bigint <= ${p.ceilingMicros}::bigint
          ON CONFLICT DO NOTHING RETURNING id
        )
        SELECT (SELECT spent_usd FROM current_spend) AS spent_usd, (SELECT id FROM inserted LIMIT 1) AS inserted_id,
          (SELECT id FROM existing LIMIT 1) AS existing_id, (SELECT usd_estimated FROM existing LIMIT 1) AS existing_usd`,
    ]);
    const row = Array.isArray(results[2]) ? results[2][0] : null;
    const prior = toMicros(row ? row.spent_usd : 0);
    if (row && row.inserted_id != null) {
      return {
        allowed: true, reserved: true, idempotent: false, mode: 'postgres', reservationId: p.reservationId,
        rowId: Number(row.inserted_id), reservedMicros: p.estimatedMicros,
        spentMicros: prior + p.estimatedMicros, ceilingMicros: p.ceilingMicros, expiresAt: p.expiresAt, reason: 'ok',
      };
    }
    if (row && row.existing_id != null) {
      if (toMicros(row.existing_usd) !== p.estimatedMicros) return unreserved(false, 'request-id-conflict', p.ceilingMicros, prior, { mode: 'postgres' });
      return {
        allowed: true, reserved: true, idempotent: true, mode: 'postgres', reservationId: p.reservationId,
        rowId: Number(row.existing_id), reservedMicros: p.estimatedMicros,
        spentMicros: prior, ceilingMicros: p.ceilingMicros, expiresAt: p.expiresAt, reason: 'ok',
      };
    }
    return unreserved(false, 'daily-budget-reached', p.ceilingMicros, prior, { mode: 'postgres' });
  }

  async function reserveMemory(dbSql, p) {
    const dayKey = p.dayStart.toISOString().slice(0, 10);
    return serialize(dbSql, async () => {
      const state = getMemoryState(dbSql);
      purgeExpiredMemory(state, p.nowMs);
      const existing = state.active.get(p.reservationId);
      if (existing) {
        const activeMicros = activeMemoryMicrosForDay(state, dayKey);
        if (existing.micros !== p.estimatedMicros) return unreserved(false, 'request-id-conflict', p.ceilingMicros, activeMicros, { mode: 'memory' });
        return {
          allowed: true, reserved: true, idempotent: true, mode: 'memory', reservationId: p.reservationId,
          reservedMicros: existing.micros, spentMicros: activeMicros, ceilingMicros: p.ceilingMicros,
          expiresAt: new Date(existing.expiresAtMs).toISOString(), reason: 'ok',
        };
      }
      const summary = await summarizeUsage(dbSql, SERVER_ACCOUNT_KEY, { from: p.dayStart, to: p.now });
      const totalBefore = toMicros(summary.totals.usdEstimated) + activeMemoryMicrosForDay(state, dayKey);
      if (totalBefore + p.estimatedMicros > p.ceilingMicros) {
        return unreserved(false, 'daily-budget-reached', p.ceilingMicros, totalBefore, { mode: 'memory' });
      }
      state.active.set(p.reservationId, {
        micros: p.estimatedMicros, expiresAtMs: p.nowMs + p.ttlMs, dayKey, route: p.route || null, model: p.model || null,
      });
      return {
        allowed: true, reserved: true, idempotent: false, mode: 'memory', reservationId: p.reservationId,
        reservedMicros: p.estimatedMicros, spentMicros: totalBefore + p.estimatedMicros,
        ceilingMicros: p.ceilingMicros, expiresAt: p.expiresAt, reason: 'ok',
      };
    });
  }

  async function reserveSpend(opts = {}) {
    const ceiling = parseCeilingUsd();
    if (!ceiling.configured) return unreserved(true, 'not-configured');
    if (!ceiling.valid) return unreserved(false, 'misconfigured');
    const ceilingMicros = toMicros(ceiling.usd);
    if (opts.isCustomerKey) return unreserved(true, 'byok', ceilingMicros);
    if (isPaidRun()) return unreserved(true, 'paid-run', ceilingMicros);
    const estimatedMicros = resolveEstimatedMicros(opts, toMicros);
    if (estimatedMicros === null) return unreserved(false, 'invalid-estimate', ceilingMicros);
    const ttlMs = resolveTtlMs(opts.reservationTtlMs);
    if (ttlMs === null) return unreserved(false, 'invalid-reservation-ttl', ceilingMicros);
    const dbSql = opts.sql || tryDefaultSql();
    if (!dbSql) return unreserved(false, 'ledger-unavailable', ceilingMicros);
    const now = opts.now instanceof Date && !Number.isNaN(opts.now.getTime()) ? opts.now : new Date();
    const nowMs = now.getTime();
    const dayStart = startOfUtcDay(now);
    const params = {
      reservationId: makeReservationId(opts.requestId), route: opts.route, model: opts.model,
      reserveSuite: formatReserveSuite(opts.route), routeTag: formatSettledSuite(opts.route),
      modelTier: modelTierFor(opts.model), estimatedMicros, estimatedUsd: Number((estimatedMicros / 1e6).toFixed(6)),
      ceilingMicros, dayStart, dayStartIso: dayStart.toISOString(), now, nowMs, nowIso: now.toISOString(),
      ttlMs, cutoffIso: new Date(nowMs - ttlMs).toISOString(), expiresAt: new Date(nowMs + ttlMs).toISOString(),
    };
    try {
      await ensureSchema(dbSql);
      return typeof dbSql.transaction === 'function' ? await reservePostgres(dbSql, params) : await reserveMemory(dbSql, params);
    } catch (err) {
      console.warn('[server-spend-guard] reserveSpend: ledger failed (failing closed):', err && err.message ? err.message : err);
      return unreserved(false, 'ledger-unavailable', ceilingMicros);
    }
  }

  async function settleSpend({ sql, reservationId, route, model, inputTokens = 0, outputTokens = 0, actualUsd, now = new Date(), isCustomerKey = false } = {}) {
    if (isCustomerKey) return { settled: false, reason: 'byok' };
    if (typeof reservationId !== 'string' || !reservationId.trim()) return { settled: false, reason: 'missing-reservation-id' };
    const id = reservationId.trim().slice(0, 64);
    const dbSql = sql || tryDefaultSql();
    if (!dbSql) return { settled: false, reason: 'ledger-unavailable', reservationId: id };
    const inTok = Number(inputTokens) > 0 ? Math.round(Number(inputTokens)) : 0;
    const outTok = Number(outputTokens) > 0 ? Math.round(Number(outputTokens)) : 0;
    const measuredUsd = actualUsd !== undefined && Number.isFinite(Number(actualUsd)) && Number(actualUsd) >= 0
      ? Number(Number(actualUsd).toFixed(6))
      : Number(usdFor(model, inTok, outTok).toFixed(6));
    const actualMicros = toMicros(measuredUsd);
    try {
      await ensureSchema(dbSql);
      if (typeof dbSql.transaction === 'function') {
        const rows = await dbSql`UPDATE usage_events
          SET suite = ${formatSettledSuite(route)}, ai_calls = 1, tokens_in = ${inTok}, tokens_out = ${outTok},
              usd_estimated = ${measuredUsd}, model_tier = ${modelTierFor(model)}
          WHERE account_key = ${SERVER_ACCOUNT_KEY} AND source_event_id = ${id} AND suite LIKE 'reserve:%'
          RETURNING id, usd_estimated`;
        const row = Array.isArray(rows) ? rows[0] : null;
        return row
          ? { settled: true, mode: 'postgres', id: Number(row.id), reservationId: id, actualMicros, usdEstimated: measuredUsd }
          : { settled: false, mode: 'postgres', reason: 'reservation-not-found', reservationId: id };
      }
      return await serialize(dbSql, async () => {
        const state = getMemoryState(dbSql);
        const rec = state.active.get(id);
        if (!rec) return { settled: false, mode: 'memory', reason: 'reservation-not-found', reservationId: id };
        state.active.delete(id);
        const ins = await recordUsage(dbSql, {
          accountKey: SERVER_ACCOUNT_KEY, surface: SERVER_SURFACE, suite: formatSettledSuite(route || rec.route),
          aiCalls: 1, tokensIn: inTok, tokensOut: outTok, usdEstimated: measuredUsd,
          keyOwner: 'gatetest', modelTier: modelTierFor(model || rec.model), occurredAt: now,
        });
        return {
          settled: true, mode: 'memory', id: ins.id, reservationId: id, reservedMicros: rec.micros,
          actualMicros, releasedHeadroomMicros: Math.max(0, rec.micros - actualMicros), usdEstimated: measuredUsd,
        };
      });
    } catch (err) {
      console.warn('[server-spend-guard] settleSpend: write failed (continuing):', err && err.message ? err.message : err);
      return { settled: false, reason: 'write-failed', reservationId: id };
    }
  }

  async function releaseSpend({ sql, reservationId, reason = 'call-failed' } = {}) {
    if (typeof reservationId !== 'string' || !reservationId.trim()) return { released: false, reason: 'missing-reservation-id' };
    const id = reservationId.trim().slice(0, 64);
    const dbSql = sql || tryDefaultSql();
    if (!dbSql) return { released: false, reason: 'ledger-unavailable', reservationId: id };
    try {
      await ensureSchema(dbSql);
      if (typeof dbSql.transaction === 'function') {
        const rows = await dbSql`DELETE FROM usage_events
          WHERE account_key = ${SERVER_ACCOUNT_KEY} AND source_event_id = ${id} AND suite LIKE 'reserve:%'
          RETURNING id, usd_estimated`;
        const row = Array.isArray(rows) ? rows[0] : null;
        return row
          ? { released: true, mode: 'postgres', reservationId: id, releasedMicros: toMicros(row.usd_estimated), reason }
          : { released: false, mode: 'postgres', reservationId: id, reason: 'reservation-not-found' };
      }
      return await serialize(dbSql, async () => {
        const state = getMemoryState(dbSql);
        const rec = state.active.get(id);
        if (!rec) return { released: false, mode: 'memory', reservationId: id, reason: 'reservation-not-found' };
        state.active.delete(id);
        return { released: true, mode: 'memory', reservationId: id, releasedMicros: rec.micros, reason };
      });
    } catch (err) {
      console.warn('[server-spend-guard] releaseSpend: delete failed (continuing):', err && err.message ? err.message : err);
      return { released: false, reason: 'write-failed', reservationId: id };
    }
  }

  async function withReservedSpend(opts, fn) {
    const reservation = await reserveSpend(opts);
    if (!reservation.allowed) return { allowed: false, reservation, settlement: null, result: null };
    if (!reservation.reserved) return { allowed: true, reservation, settlement: null, result: await fn(reservation) };
    try {
      const result = await fn(reservation);
      const usage = typeof opts.extractUsage === 'function' ? (opts.extractUsage(result) || {}) : {};
      const settlement = await settleSpend({
        sql: opts.sql, reservationId: reservation.reservationId, route: opts.route,
        model: usage.model || opts.model, inputTokens: usage.inputTokens || 0,
        outputTokens: usage.outputTokens || 0, actualUsd: usage.actualUsd, now: opts.now, isCustomerKey: opts.isCustomerKey,
      });
      return { allowed: true, reservation, settlement, result };
    } catch (err) {
      await releaseSpend({ sql: opts.sql, reservationId: reservation.reservationId, reason: 'call-failed' });
      throw err;
    }
  }

  return { reserveSpend, settleSpend, releaseSpend, withReservedSpend, DEFAULT_RESERVATION_TTL_MS };
}

module.exports = { RESERVE_SUITE_PREFIX, DEFAULT_RESERVATION_TTL_MS, createSpendReservationHelpers };
