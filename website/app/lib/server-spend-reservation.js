'use strict';

/**
 * GT-F.123 — Atomic pre-call AI spend reservation, settlement, and release.
 *
 * Closes the check-then-spend concurrency race in `server-spend-guard.js`:
 *   - PostgreSQL (`sql.transaction`): `pg_advisory_xact_lock` per UTC day,
 *     purges only rows whose per-reservation expiry has passed, sums the full
 *     UTC day `[dayStart, nextDayStart)` so staggered-timestamp calls never
 *     miss concurrent commits, and conditionally inserts a `reserve:<route>` row.
 *   - Fallback clients (no `.transaction`): per-client serialized async queue
 *     over an in-memory active map with identical per-row TTL and full-day checks.
 */

const crypto = require('node:crypto');
const { DEFAULT_RESERVATION_TTL_MS } = require('../../../src/core/ai-spend-reservation');
const { usdFor } = require('../../../src/core/budget-tracker');
const { withTenantTransaction, withTenantQuery } = require('./tenant-rls');

const RESERVE_SUITE_PREFIX = 'reserve:';
const EXPIRY_TAG_PREFIX = 'exp:';
const DAY_MS = 86400_000;
const MAX_CLOSED_IDS = 2048;
const memoryStates = new WeakMap();

function getMemoryState(sqlClient) {
  let state = memoryStates.get(sqlClient);
  if (!state) {
    state = { tail: Promise.resolve(), active: new Map(), closed: new Map() };
    memoryStates.set(sqlClient, state);
  }
  return state;
}

function rememberClosed(state, id, status) {
  state.closed.set(id, status);
  if (state.closed.size > MAX_CLOSED_IDS) state.closed.delete(state.closed.keys().next().value);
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

function parseNonNegativeNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function resolveMeasuredUsd(actualUsd, actualCostUsd, model, inTok, outTok) {
  const parsed = parseNonNegativeNumber(actualUsd ?? actualCostUsd);
  return parsed !== null ? Number(parsed.toFixed(6)) : Number(usdFor(model, inTok, outTok).toFixed(6));
}

function resolveEstimatedMicros(opts, toMicros) {
  if (opts.estimatedMicros !== undefined) {
    if (typeof opts.estimatedMicros === 'boolean') return null;
    const m = Number(opts.estimatedMicros);
    return Number.isInteger(m) && m > 0 ? m : null;
  }
  const rawUsd = opts.estimatedUsd ?? opts.estimatedCostUsd;
  if (rawUsd !== undefined && rawUsd !== null) {
    const u = parseNonNegativeNumber(rawUsd);
    if (u === null || u <= 0) return null;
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
  allowed, notChecked: !allowed, reserved: false, reservationId: null, reservedMicros: 0, spentMicros, ceilingMicros, reason, ...extra,
});

function createSpendReservationHelpers(deps) {
  const {
    SERVER_ACCOUNT_KEY, SERVER_SURFACE, toMicros, parseCeilingUsd, tryDefaultSql,
    isPaidRun, recordUsage, summarizeUsage, ensureSchema, modelTierFor, startOfUtcDay,
  } = deps;

  async function reservePostgres(dbSql, p) {
    const lockKey = `gatetest:spend-reserve:${SERVER_ACCOUNT_KEY}:${p.dayStartIso.slice(0, 10)}`;
    const results = await withTenantTransaction(dbSql, SERVER_ACCOUNT_KEY, (tx) => [
      tx`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`,
      tx`DELETE FROM usage_events WHERE account_key = ${SERVER_ACCOUNT_KEY}
          AND suite LIKE 'reserve:%'
          AND (CASE WHEN tier ~ '^exp:[0-9]+$' THEN substring(tier FROM 5)::bigint <= ${p.nowMs}::bigint ELSE false END
            OR (COALESCE(tier, '') !~ '^exp:[0-9]+$' AND occurred_at < ${p.defaultCutoffIso}::timestamptz))`,
      tx`WITH existing AS (
          SELECT id, usd_estimated, suite FROM usage_events
          WHERE account_key = ${SERVER_ACCOUNT_KEY} AND source_event_id = ${p.reservationId} LIMIT 1
        ), current_spend AS (
          SELECT COALESCE(SUM(usd_estimated), 0)::double precision AS spent_usd FROM usage_events
          WHERE account_key = ${SERVER_ACCOUNT_KEY}
            AND occurred_at >= ${p.dayStartIso}::timestamptz AND occurred_at < ${p.nextDayStartIso}::timestamptz
        ), inserted AS (
          INSERT INTO usage_events (occurred_at, account_key, surface, suite, ai_calls, tokens_in, tokens_out,
             usd_estimated, key_owner, model_tier, scan_id, tier, source_event_id)
          SELECT ${p.nowIso}::timestamptz, ${SERVER_ACCOUNT_KEY}, ${SERVER_SURFACE}, ${p.reserveSuite},
            0, 0, 0, ${p.estimatedUsd}, 'gatetest', ${p.modelTier}, ${p.routeTag}, ${p.expiresTag}, ${p.reservationId}
          FROM current_spend
          WHERE NOT EXISTS (SELECT 1 FROM existing)
            AND ROUND(current_spend.spent_usd * 1000000)::bigint + ${p.estimatedMicros}::bigint <= ${p.ceilingMicros}::bigint
          ON CONFLICT DO NOTHING RETURNING id
        )
        SELECT (SELECT spent_usd FROM current_spend) AS spent_usd, (SELECT id FROM inserted LIMIT 1) AS inserted_id,
          (SELECT id FROM existing LIMIT 1) AS existing_id, (SELECT usd_estimated FROM existing LIMIT 1) AS existing_usd,
          (SELECT suite FROM existing LIMIT 1) AS existing_suite`,
    ]);
    const row = Array.isArray(results[2]) ? results[2][0] : null;
    const prior = toMicros(row ? row.spent_usd : 0);
    if (row && row.inserted_id != null) {
      return {
        allowed: true, notChecked: false, reserved: true, idempotent: false, mode: 'postgres', reservationId: p.reservationId,
        rowId: Number(row.inserted_id), reservedMicros: p.estimatedMicros,
        spentMicros: prior + p.estimatedMicros, ceilingMicros: p.ceilingMicros, expiresAt: p.expiresAt, reason: 'ok',
      };
    }
    if (row && row.existing_id != null) {
      const isActive = typeof row.existing_suite === 'string' && row.existing_suite.startsWith(RESERVE_SUITE_PREFIX);
      if (!isActive) return unreserved(false, 'reservation-already-settled', p.ceilingMicros, prior, { mode: 'postgres' });
      if (toMicros(row.existing_usd) !== p.estimatedMicros) return unreserved(false, 'request-id-conflict', p.ceilingMicros, prior, { mode: 'postgres' });
      return {
        allowed: true, notChecked: false, reserved: true, idempotent: true, mode: 'postgres', reservationId: p.reservationId,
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
      const closedStatus = state.closed.get(p.reservationId);
      if (closedStatus === 'settled') {
        return unreserved(false, 'reservation-already-settled', p.ceilingMicros, activeMemoryMicrosForDay(state, dayKey), { mode: 'memory' });
      }
      const existing = state.active.get(p.reservationId);
      if (existing) {
        const activeMicros = activeMemoryMicrosForDay(state, dayKey);
        if (existing.micros !== p.estimatedMicros) return unreserved(false, 'request-id-conflict', p.ceilingMicros, activeMicros, { mode: 'memory' });
        return {
          allowed: true, notChecked: false, reserved: true, idempotent: true, mode: 'memory', reservationId: p.reservationId,
          reservedMicros: existing.micros, spentMicros: activeMicros, ceilingMicros: p.ceilingMicros,
          expiresAt: new Date(existing.expiresAtMs).toISOString(), reason: 'ok',
        };
      }
      const dayEnd = new Date(p.nextDayStart.getTime() - 1);
      const summary = await summarizeUsage(dbSql, SERVER_ACCOUNT_KEY, { from: p.dayStart, to: dayEnd });
      const totalBefore = toMicros(summary.totals.usdEstimated) + activeMemoryMicrosForDay(state, dayKey);
      if (totalBefore + p.estimatedMicros > p.ceilingMicros) {
        return unreserved(false, 'daily-budget-reached', p.ceilingMicros, totalBefore, { mode: 'memory' });
      }
      state.active.set(p.reservationId, {
        micros: p.estimatedMicros, expiresAtMs: p.nowMs + p.ttlMs, dayKey, route: p.route || null, model: p.model || null,
      });
      return {
        allowed: true, notChecked: false, reserved: true, idempotent: false, mode: 'memory', reservationId: p.reservationId,
        reservedMicros: p.estimatedMicros, spentMicros: totalBefore + p.estimatedMicros,
        ceilingMicros: p.ceilingMicros, expiresAt: p.expiresAt, reason: 'ok',
      };
    });
  }

  async function reserveSpend(opts = {}) {
    if (opts.isCustomerKey) return unreserved(true, 'byok', null);
    if (isPaidRun()) return unreserved(true, 'paid-run', null);
    const ceiling = parseCeilingUsd();
    if (!ceiling.configured) return unreserved(true, 'not-configured');
    if (!ceiling.valid) return unreserved(false, 'misconfigured');
    const ceilingMicros = toMicros(ceiling.usd);
    const estimatedMicros = resolveEstimatedMicros(opts, toMicros);
    if (estimatedMicros === null) return unreserved(false, 'invalid-estimate', ceilingMicros);
    const ttlMs = resolveTtlMs(opts.reservationTtlMs);
    if (ttlMs === null) return unreserved(false, 'invalid-reservation-ttl', ceilingMicros);
    const dbSql = opts.sql || tryDefaultSql();
    if (!dbSql) return unreserved(false, 'ledger-unavailable', ceilingMicros);
    const now = opts.now instanceof Date && !Number.isNaN(opts.now.getTime()) ? opts.now : new Date();
    const nowMs = now.getTime();
    const dayStart = startOfUtcDay(now);
    const nextDayStart = new Date(dayStart.getTime() + DAY_MS);
    const route = opts.route !== undefined ? opts.route : opts.feature;
    const params = {
      reservationId: makeReservationId(opts.requestId), route, model: opts.model,
      reserveSuite: formatReserveSuite(route), routeTag: formatSettledSuite(route),
      modelTier: modelTierFor(opts.model), estimatedMicros, estimatedUsd: Number((estimatedMicros / 1e6).toFixed(6)),
      ceilingMicros, dayStart, nextDayStart, dayStartIso: dayStart.toISOString(),
      nextDayStartIso: nextDayStart.toISOString(), now, nowMs, nowIso: now.toISOString(), ttlMs,
      expiresTag: `${EXPIRY_TAG_PREFIX}${nowMs + ttlMs}`,
      defaultCutoffIso: new Date(nowMs - DEFAULT_RESERVATION_TTL_MS).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
    };
    try {
      await ensureSchema(dbSql);
      return typeof dbSql.transaction === 'function' ? await reservePostgres(dbSql, params) : await reserveMemory(dbSql, params);
    } catch (err) {
      console.warn('[server-spend-guard] reserveSpend: ledger failed (failing closed):', err && err.message ? err.message : err);
      return unreserved(false, 'ledger-unavailable', ceilingMicros);
    }
  }

  async function settleSpend({ sql, reservationId, route, feature, model, inputTokens = 0, outputTokens = 0, actualUsd, actualCostUsd, now = new Date(), isCustomerKey = false } = {}) {
    if (isCustomerKey) return { settled: false, reason: 'byok' };
    if (typeof reservationId !== 'string' || !reservationId.trim()) return { settled: false, reason: 'missing-reservation-id' };
    const id = reservationId.trim().slice(0, 64);
    const dbSql = sql || tryDefaultSql();
    if (!dbSql) return { settled: false, reason: 'ledger-unavailable', reservationId: id };
    const inTok = Number(inputTokens) > 0 ? Math.round(Number(inputTokens)) : 0;
    const outTok = Number(outputTokens) > 0 ? Math.round(Number(outputTokens)) : 0;
    const measuredUsd = resolveMeasuredUsd(actualUsd, actualCostUsd, model, inTok, outTok);
    const actualMicros = toMicros(measuredUsd);
    const settledSuite = formatSettledSuite(route !== undefined ? route : feature);
    const settledModelTier = modelTierFor(model);
    try {
      await ensureSchema(dbSql);
      if (typeof dbSql.transaction === 'function') {
        const rows = await withTenantQuery(dbSql, SERVER_ACCOUNT_KEY, (tx) => tx`WITH prior AS (
            SELECT id, usd_estimated AS prior_usd, suite AS prior_suite, model_tier AS prior_model_tier
            FROM usage_events
            WHERE account_key = ${SERVER_ACCOUNT_KEY} AND source_event_id = ${id} AND suite LIKE 'reserve:%'
            FOR UPDATE
          ), updated AS (
            UPDATE usage_events u
            SET suite = COALESCE(${settledSuite}::text, NULLIF(substring(prior.prior_suite FROM 9), '')),
                ai_calls = 1, tokens_in = ${inTok}, tokens_out = ${outTok},
                usd_estimated = ${measuredUsd},
                model_tier = COALESCE(${settledModelTier}::text, prior.prior_model_tier),
                tier = NULL
            FROM prior WHERE u.id = prior.id RETURNING u.id
          )
          SELECT updated.id, prior.prior_usd FROM updated JOIN prior ON prior.id = updated.id`);
        const row = Array.isArray(rows) ? rows[0] : null;
        if (row) {
          const reservedMicros = toMicros(row.prior_usd);
          return {
            settled: true, mode: 'postgres', id: Number(row.id), reservationId: id, reservedMicros,
            actualMicros, releasedHeadroomMicros: Math.max(0, reservedMicros - actualMicros), usdEstimated: measuredUsd,
          };
        }
        // Slow call finished after TTL expiry: record actual spend idempotently unless already settled.
        const existing = await withTenantQuery(dbSql, SERVER_ACCOUNT_KEY, (tx) => tx`SELECT id FROM usage_events
          WHERE account_key = ${SERVER_ACCOUNT_KEY} AND source_event_id = ${id} LIMIT 1`);
        if (Array.isArray(existing) && existing.length > 0) {
          return { settled: false, mode: 'postgres', reason: 'already-settled', reservationId: id };
        }
        const ins = await recordUsage(dbSql, {
          accountKey: SERVER_ACCOUNT_KEY, surface: SERVER_SURFACE, suite: settledSuite,
          aiCalls: 1, tokensIn: inTok, tokensOut: outTok, usdEstimated: measuredUsd,
          keyOwner: 'gatetest', modelTier: settledModelTier, occurredAt: now, sourceEventId: id,
        });
        return ins.duplicate
          ? { settled: false, mode: 'postgres', reason: 'already-settled', reservationId: id }
          : {
            settled: true, mode: 'postgres', settledAfterExpiry: true, id: ins.id, reservationId: id,
            reservedMicros: 0, actualMicros, releasedHeadroomMicros: 0, usdEstimated: measuredUsd,
          };
      }
      return await serialize(dbSql, async () => {
        const state = getMemoryState(dbSql);
        const closedStatus = state.closed.get(id);
        if (closedStatus === 'settled') return { settled: false, mode: 'memory', reason: 'already-settled', reservationId: id };
        if (closedStatus === 'released') return { settled: false, mode: 'memory', reason: 'already-released', reservationId: id };
        const rec = state.active.get(id);
        const ins = await recordUsage(dbSql, {
          accountKey: SERVER_ACCOUNT_KEY, surface: SERVER_SURFACE,
          suite: settledSuite || (rec ? formatSettledSuite(rec.route) : null),
          aiCalls: 1, tokensIn: inTok, tokensOut: outTok, usdEstimated: measuredUsd,
          keyOwner: 'gatetest', modelTier: settledModelTier || (rec ? modelTierFor(rec.model) : null),
          occurredAt: now, sourceEventId: id,
        });
        if (rec) state.active.delete(id);
        rememberClosed(state, id, 'settled');
        const reservedMicros = rec ? rec.micros : 0;
        return {
          settled: true, mode: 'memory', ...(rec ? {} : { settledAfterExpiry: true }),
          id: ins.id, reservationId: id, reservedMicros, actualMicros,
          releasedHeadroomMicros: Math.max(0, reservedMicros - actualMicros), usdEstimated: measuredUsd,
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
        const rows = await withTenantQuery(dbSql, SERVER_ACCOUNT_KEY, (tx) => tx`DELETE FROM usage_events
          WHERE account_key = ${SERVER_ACCOUNT_KEY} AND source_event_id = ${id} AND suite LIKE 'reserve:%'
          RETURNING id, usd_estimated`);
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
        rememberClosed(state, id, 'released');
        return { released: true, mode: 'memory', reservationId: id, releasedMicros: rec.micros, reason };
      });
    } catch (err) {
      console.warn('[server-spend-guard] releaseSpend: delete failed (continuing):', err && err.message ? err.message : err);
      return { released: false, reason: 'write-failed', reservationId: id };
    }
  }

  async function settleServerSpend(reservationOrOpts, extraOpts = {}) {
    if (reservationOrOpts && typeof reservationOrOpts === 'object' && 'reserved' in reservationOrOpts) {
      const merged = { ...extraOpts };
      if (!reservationOrOpts.reserved) {
        if (reservationOrOpts.reason === 'byok' || reservationOrOpts.reason === 'paid-run' || merged.isCustomerKey || isPaidRun()) {
          const skipReason = reservationOrOpts.reason === 'byok' || reservationOrOpts.reason === 'paid-run'
            ? reservationOrOpts.reason
            : (merged.isCustomerKey ? 'byok' : 'paid-run');
          return { settled: false, recorded: false, reason: skipReason };
        }
        if (reservationOrOpts.reason !== 'not-configured') {
          return { settled: false, recorded: false, reason: reservationOrOpts.reason || 'not-reserved' };
        }
        const dbSql = merged.sql || tryDefaultSql();
        if (!dbSql) return { settled: false, recorded: false, reason: 'ledger-unavailable' };
        const inTok = Number(merged.inputTokens) > 0 ? Math.round(Number(merged.inputTokens)) : 0;
        const outTok = Number(merged.outputTokens) > 0 ? Math.round(Number(merged.outputTokens)) : 0;
        const measuredUsd = resolveMeasuredUsd(merged.actualUsd, merged.actualCostUsd, merged.model, inTok, outTok);
        if (inTok === 0 && outTok === 0 && measuredUsd === 0) return { settled: false, recorded: false, reason: 'no-usage' };
        try {
          const ins = await recordUsage(dbSql, {
            accountKey: SERVER_ACCOUNT_KEY, surface: SERVER_SURFACE,
            suite: formatSettledSuite(merged.route !== undefined ? merged.route : merged.feature),
            aiCalls: 1, tokensIn: inTok, tokensOut: outTok, usdEstimated: measuredUsd,
            keyOwner: 'gatetest', modelTier: modelTierFor(merged.model), occurredAt: merged.now || new Date(),
          });
          return { settled: false, recorded: true, id: ins.id, actualMicros: toMicros(measuredUsd), usdEstimated: measuredUsd, reason: 'not-configured' };
        } catch (err) {
          console.warn('[server-spend-guard] settleServerSpend: write failed (continuing):', err && err.message ? err.message : err);
          return { settled: false, recorded: false, reason: 'write-failed' };
        }
      }
      return settleSpend({ ...merged, reservationId: reservationOrOpts.reservationId });
    }
    return settleSpend(reservationOrOpts);
  }

  async function releaseServerSpend(reservationOrOpts, extraOpts = {}) {
    if (reservationOrOpts && typeof reservationOrOpts === 'object' && 'reserved' in reservationOrOpts) {
      if (!reservationOrOpts.reserved) return { released: false, reason: reservationOrOpts.reason || 'not-reserved' };
      return releaseSpend({ ...extraOpts, reservationId: reservationOrOpts.reservationId });
    }
    return releaseSpend(reservationOrOpts);
  }

  async function withReservedSpend(opts, fn) {
    const reservation = await reserveSpend(opts);
    if (!reservation.allowed) return { allowed: false, reservation, settlement: null, result: null };
    const effectiveRoute = opts.route !== undefined ? opts.route : opts.feature;
    if (!reservation.reserved) {
      const result = await fn(reservation);
      if (reservation.reason === 'not-configured' && typeof opts.extractUsage === 'function' && !opts.isCustomerKey && !isPaidRun()) {
        const usage = opts.extractUsage(result);
        if (usage && usage.release !== true && usage.skipRecord !== true) {
          const settlement = await settleServerSpend(reservation, {
            sql: opts.sql, route: effectiveRoute, model: usage.model || opts.model,
            inputTokens: usage.inputTokens || 0, outputTokens: usage.outputTokens || 0,
            actualUsd: usage.actualUsd, actualCostUsd: usage.actualCostUsd, now: opts.now, isCustomerKey: opts.isCustomerKey,
          });
          return { allowed: true, reservation, settlement, result };
        }
      }
      return { allowed: true, reservation, settlement: null, result };
    }
    try {
      const result = await fn(reservation);
      const usage = typeof opts.extractUsage === 'function' ? (opts.extractUsage(result) || {}) : {};
      if (usage.release === true) {
        await releaseSpend({ sql: opts.sql, reservationId: reservation.reservationId, reason: usage.reason || 'call-not-billed' });
        return { allowed: true, reservation, settlement: null, released: true, result };
      }
      const settlement = await settleSpend({
        sql: opts.sql, reservationId: reservation.reservationId, route: effectiveRoute,
        model: usage.model || opts.model, inputTokens: usage.inputTokens || 0,
        outputTokens: usage.outputTokens || 0, actualUsd: usage.actualUsd, actualCostUsd: usage.actualCostUsd,
        now: opts.now, isCustomerKey: opts.isCustomerKey,
      });
      return { allowed: true, reservation, settlement, result };
    } catch (err) {
      await releaseSpend({ sql: opts.sql, reservationId: reservation.reservationId, reason: 'call-failed' });
      throw err;
    }
  }

  return {
    reserveSpend, settleSpend, releaseSpend, withReservedSpend,
    reserveServerSpend: reserveSpend, settleServerSpend, releaseServerSpend,
    withServerSpendReservation: withReservedSpend, DEFAULT_RESERVATION_TTL_MS,
  };
}

module.exports = { RESERVE_SUITE_PREFIX, DEFAULT_RESERVATION_TTL_MS, createSpendReservationHelpers };
