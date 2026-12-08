'use strict';

/**
 * GT-F.104 — Daily server-key spend guard & ledger settlement for hosted CLI engine dispatch.
 * Non-AI tiers never receive the AI key; verified paid runs (`withPaidRun(true)`) are never
 * blocked by or booked to `server:gatetest`; server-key AI runs reserve daily headroom
 * atomically, fail closed when at/over ceiling or unreadable, and settle/release in `finally`.
 */

const { recordServerSpend, reserveServerSpend, settleServerSpend, releaseServerSpend, describeNotChecked, isPaidRun } = require('./server-spend-guard');
const { CHEAP_MODEL } = require('./engine-models');
const { AI_ENGINE_MODULES } = require('./tier-exclusions');
const { redactForLog } = require('./api-error');

const DEFAULT_ENGINE_SPEND_ROUTE = 'scan-engine-dispatch';
const DEFAULT_ENGINE_ESTIMATE_USD = 0.05;
const NO_AI_TIERS = new Set(['deterministic', 'quick', 'quick_shadow']);
const AI_MODULE_SET = new Set(AI_ENGINE_MODULES);

const toMicros = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 1e6) : 0; };
const fromMicros = (m) => Number(((Number(m) || 0) / 1e6).toFixed(6));
const nonNegInt = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : 0; };
const trimOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Decide whether the hosted CLI engine child may receive the server AI key (fails closed). */
async function decideEngineAiKeyAccess({ tier, paidRun, sql, now = new Date(), estimateUsd, route = DEFAULT_ENGINE_SPEND_ROUTE, repo, checkSpend, reserveSpend } = {}) {
  const normalizedTier = typeof tier === 'string' ? tier.trim().toLowerCase() : '';
  if (NO_AI_TIERS.has(normalizedTier)) {
    return { allowAiKey: false, guarded: false, blockedByCeiling: false, reason: 'tier-no-ai', notCheckedCode: null, notCheckedReason: null, spentMicros: 0, ceilingMicros: null, reservation: null };
  }
  if (paidRun === true || (paidRun === undefined && isPaidRun())) {
    return { allowAiKey: true, guarded: false, blockedByCeiling: false, reason: 'paid-run', notCheckedCode: null, notCheckedReason: null, spentMicros: 0, ceilingMicros: null, reservation: null };
  }

  const effectiveRoute = trimOrNull(route) || DEFAULT_ENGINE_SPEND_ROUTE;
  const estUsd = estimateUsd === undefined ? DEFAULT_ENGINE_ESTIMATE_USD : estimateUsd;
  let decision = null;
  try {
    decision = (typeof checkSpend === 'function' && typeof reserveSpend !== 'function')
      ? await checkSpend({ sql, now })
      : await (typeof reserveSpend === 'function' ? reserveSpend : reserveServerSpend)({ sql, route: effectiveRoute, repo, model: CHEAP_MODEL, estimatedCostUsd: estUsd, now });
  } catch (err) { // error-ok — fail closed rather than spending past an unreadable daily ceiling
    console.warn('[engine-spend-guard] spend check failed (failing closed):', redactForLog(err instanceof Error ? err.message : String(err)));
    decision = { allowed: false, spentMicros: 0, ceilingMicros: null, reason: 'ledger-unavailable' };
  }

  const spentMicros = nonNegInt(decision && decision.spentMicros);
  const ceilingMicros = decision && Number.isFinite(decision.ceilingMicros) ? decision.ceilingMicros : null;
  if (!decision || decision.allowed !== true) {
    const reason = trimOrNull(decision && decision.reason) || 'ledger-unavailable';
    const described = describeNotChecked({ reason });
    return { allowAiKey: false, guarded: true, blockedByCeiling: true, reason, notCheckedCode: described.code, notCheckedReason: `AI review ${described.message}`, spentMicros, ceilingMicros, reservation: null };
  }
  return {
    allowAiKey: true, guarded: true, blockedByCeiling: false, reason: trimOrNull(decision.reason) || 'ok',
    notCheckedCode: null, notCheckedReason: null, spentMicros, ceilingMicros,
    reservation: Object.prototype.hasOwnProperty.call(decision, 'reserved') ? decision : null,
  };
}

/** Extract total AI cost/tokens from a CLI result without double-counting modules vs engineMeta. */
function extractEngineAiCost(cliResult) {
  const models = []; const aiModulesWithCost = [];
  let modMicros = 0; let modIn = 0; let modOut = 0;
  if (cliResult && Array.isArray(cliResult.modules)) {
    for (const m of cliResult.modules) {
      if (!m || typeof m !== 'object') continue;
      const costMicros = toMicros(m.costUsd);
      const inTok = nonNegInt(m.inputTokens !== undefined ? m.inputTokens : m.tokensIn);
      const outTok = nonNegInt(m.outputTokens !== undefined ? m.outputTokens : m.tokensOut);
      if (costMicros > 0 || inTok > 0 || outTok > 0) {
        modMicros += costMicros; modIn += inTok; modOut += outTok;
        const model = trimOrNull(m.model);
        if (model && !models.includes(model)) models.push(model);
        const name = trimOrNull(m.name);
        if (name) aiModulesWithCost.push(name);
      }
    }
  }
  const meta = cliResult && cliResult.engineMeta && typeof cliResult.engineMeta === 'object' ? cliResult.engineMeta : null;
  let metaMicros = 0; let metaIn = 0; let metaOut = 0; let metaModel = null;
  if (meta) {
    metaMicros = toMicros(meta.aiCostUsd !== undefined ? meta.aiCostUsd : meta.costUsd);
    const tok = (meta.tokens && typeof meta.tokens === 'object') ? meta.tokens : (meta.aiTokens && typeof meta.aiTokens === 'object' ? meta.aiTokens : null);
    metaIn = nonNegInt(meta.inputTokens ?? meta.tokensIn ?? (tok ? (tok.inputTokens ?? tok.input ?? tok.in) : 0));
    metaOut = nonNegInt(meta.outputTokens ?? meta.tokensOut ?? (tok ? (tok.outputTokens ?? tok.output ?? tok.out) : 0));
    metaModel = trimOrNull(meta.aiModel ?? meta.model);
  }
  const finalMicros = modMicros > 0 ? modMicros : metaMicros;
  const finalIn = modIn > 0 ? modIn : metaIn;
  const finalOut = modOut > 0 ? modOut : metaOut;
  if (metaModel && models.length === 0 && (finalMicros > 0 || finalIn > 0 || finalOut > 0)) models.push(metaModel);
  return { costUsd: fromMicros(finalMicros), inputTokens: finalIn, outputTokens: finalOut, models, aiModulesWithCost };
}

/** Settle or release server-key spend after a CLI engine run finishes (or fails). Never throws. */
async function settleEngineAiSpend({ guardDecision, cliResult = null, owner = '', repo = '', tier = '', sql, now = new Date(), paidRun, route = DEFAULT_ENGINE_SPEND_ROUTE, recordSpend, settleReservation, releaseReservation, releaseReason = 'no-ai-spend' } = {}) {
  if (paidRun === true || (paidRun === undefined && isPaidRun())) return { settled: false, recorded: false, released: false, reason: 'paid-run', costUsd: 0 };
  if (!guardDecision || !guardDecision.guarded) return { settled: false, recorded: false, released: false, reason: (guardDecision && guardDecision.reason) || 'not-guarded', costUsd: 0 };
  if (guardDecision.blockedByCeiling) return { settled: false, recorded: false, released: false, reason: 'blocked-by-ceiling', costUsd: 0 };

  const usage = extractEngineAiCost(cliResult);
  const hasUsage = usage.costUsd > 0 || usage.inputTokens > 0 || usage.outputTokens > 0;
  const reservation = guardDecision.reservation || null;
  const hasActiveRes = Boolean(reservation && reservation.reserved && reservation.reservationId);
  const effectiveRoute = trimOrNull(route) || DEFAULT_ENGINE_SPEND_ROUTE;
  const baseMeta = { sql, route: effectiveRoute, repo: owner && repo ? `${owner}/${repo}` : null, tier: tier || undefined, model: usage.models[0] || CHEAP_MODEL, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, now };

  try {
    if (!hasUsage) {
      if (!hasActiveRes) return { settled: false, recorded: false, released: false, reason: 'no-ai-spend', costUsd: 0, usage };
      const rel = await (typeof releaseReservation === 'function' ? releaseReservation : releaseServerSpend)(reservation, { sql, reason: releaseReason });
      return { settled: false, recorded: false, released: Boolean(rel && rel.released), reason: releaseReason, costUsd: 0, usage };
    }
    if (hasActiveRes || (reservation && typeof recordSpend !== 'function')) {
      const out = await (typeof settleReservation === 'function' ? settleReservation : settleServerSpend)(reservation, { ...baseMeta, actualCostUsd: usage.costUsd > 0 ? usage.costUsd : undefined });
      return { settled: Boolean(out && out.settled), recorded: Boolean(out && (out.settled || out.recorded)), released: false, id: out && out.id != null ? out.id : null, costUsd: out && typeof out.usdEstimated === 'number' ? out.usdEstimated : usage.costUsd, reason: (out && out.reason) || 'ok', usage };
    }
    const out = typeof recordSpend === 'function'
      ? await recordSpend({ ...baseMeta, costUsd: usage.costUsd })
      : (usage.costUsd > 0
        ? await settleServerSpend({ reserved: false, reason: 'not-configured' }, { ...baseMeta, actualCostUsd: usage.costUsd })
        : await recordServerSpend(baseMeta));
    return { settled: false, recorded: Boolean(out && out.recorded), released: false, id: out && out.id != null ? out.id : null, costUsd: out && typeof out.usdEstimated === 'number' ? out.usdEstimated : usage.costUsd, reason: (out && out.reason) || 'ok', usage };
  } catch (err) { // error-ok — ledger settlement must never fail or discard a completed scan
    console.warn('[engine-spend-guard] spend settlement failed (continuing):', redactForLog(err instanceof Error ? err.message : String(err)));
    return { settled: false, recorded: false, released: false, reason: 'settlement-failed', costUsd: usage.costUsd, usage };
  }
}

/** Annotate skipped/not-checked AI modules with vendor-neutral `notCheckedReason` when ceiling withheld AI key. */
function annotateBudgetBlockedModules(modules, guardDecision) {
  if (!guardDecision || !guardDecision.blockedByCeiling || !Array.isArray(modules)) return modules;
  const reason = guardDecision.notCheckedReason || 'AI review not checked: daily AI budget reached';
  return modules.map((m) => {
    if (!m || typeof m !== 'object' || !AI_MODULE_SET.has(m.name)) return m;
    if (m.status === 'skipped' || Boolean(m.notChecked)) {
      return { ...m, status: m.status === 'failed' ? 'failed' : 'skipped', notChecked: reason, skipped: m.status === 'skipped' ? reason : m.skipped, skipReason: 'ai-unavailable' };
    }
    return m;
  });
}

module.exports = { DEFAULT_ENGINE_SPEND_ROUTE, DEFAULT_ENGINE_ESTIMATE_USD, NO_AI_TIERS, decideEngineAiKeyAccess, extractEngineAiCost, settleEngineAiSpend, annotateBudgetBlockedModules };
