'use strict';

/** GT-F.104 — Daily server-key spend guard & ledger settlement for hosted CLI engine dispatch. */

const { recordServerSpend, reserveServerSpend, settleServerSpend, releaseServerSpend, describeNotChecked, isPaidRun } = require('./server-spend-guard');
const { CHEAP_MODEL } = require('./engine-models');
const { AI_ENGINE_MODULES } = require('./tier-exclusions');
const { redactForLog } = require('./api-error');

const DEFAULT_ENGINE_SPEND_ROUTE = 'scan-engine-dispatch';
const DEFAULT_ENGINE_ESTIMATE_USD = 0.05;
const NO_AI_TIERS = new Set(['deterministic', 'quick', 'quick_shadow']);
const AI_MODULE_SET = new Set(AI_ENGINE_MODULES);
const KEY_LEAK_RE = /\bANTHROPIC_API_KEY\b|\bno key\b|\bclaude\b|\banthropic\b/i;

const toMicros = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 1e6) : 0; };
const fromMicros = (m) => Number(((Number(m) || 0) / 1e6).toFixed(6));
const nonNegInt = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : 0; };
const trimOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const unguarded = (allowAiKey, reason) => ({ allowAiKey, guarded: false, blockedByCeiling: false, reason, notCheckedCode: null, notCheckedReason: null, spentMicros: 0, ceilingMicros: null, reservation: null });

/** Decide whether the hosted CLI engine child may receive the server AI key (fails closed). */
async function decideEngineAiKeyAccess({ tier, modules, paidRun, sql, now = new Date(), estimateUsd, route = DEFAULT_ENGINE_SPEND_ROUTE, repo, checkSpend, reserveSpend } = {}) {
  if (NO_AI_TIERS.has(typeof tier === 'string' ? tier.trim().toLowerCase() : '')) return unguarded(false, 'tier-no-ai');
  if (Array.isArray(modules) && modules.length > 0 && !modules.some((m) => AI_MODULE_SET.has(m))) return unguarded(false, 'modules-no-ai');
  if (paidRun === true || (paidRun === undefined && isPaidRun())) return unguarded(true, 'paid-run');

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

/** Extract total AI cost/tokens holistically from `modules`, else holistically from `engineMeta.aiUsage`/`engineMeta`. */
function extractEngineAiCost(cliResult) {
  const models = []; const aiModulesWithCost = [];
  let modMicros = 0; let modIn = 0; let modOut = 0;
  for (const m of (cliResult && Array.isArray(cliResult.modules) ? cliResult.modules : [])) {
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
  if (modMicros > 0 || modIn > 0 || modOut > 0) return { costUsd: fromMicros(modMicros), inputTokens: modIn, outputTokens: modOut, models, aiModulesWithCost };

  const meta = cliResult && cliResult.engineMeta && typeof cliResult.engineMeta === 'object' ? cliResult.engineMeta : null;
  if (!meta) return { costUsd: 0, inputTokens: 0, outputTokens: 0, models: [], aiModulesWithCost: [] };
  const src = meta.aiUsage && typeof meta.aiUsage === 'object' ? meta.aiUsage : meta;
  const tok = (src.tokens && typeof src.tokens === 'object') ? src.tokens : (src.aiTokens && typeof src.aiTokens === 'object' ? src.aiTokens : null);
  const metaMicros = toMicros(src.costUsd !== undefined ? src.costUsd : src.aiCostUsd);
  const metaIn = nonNegInt(src.inputTokens ?? src.tokensIn ?? (tok ? (tok.inputTokens ?? tok.input ?? tok.in) : 0));
  const metaOut = nonNegInt(src.outputTokens ?? src.tokensOut ?? (tok ? (tok.outputTokens ?? tok.output ?? tok.out) : 0));
  const metaModels = [];
  if (Array.isArray(src.models)) for (const e of src.models) { const s = trimOrNull(e); if (s && !metaModels.includes(s)) metaModels.push(s); }
  const singleModel = trimOrNull(src.aiModel ?? src.model);
  if (singleModel && metaModels.length === 0 && (metaMicros > 0 || metaIn > 0 || metaOut > 0)) metaModels.push(singleModel);
  return { costUsd: fromMicros(metaMicros), inputTokens: metaIn, outputTokens: metaOut, models: metaModels, aiModulesWithCost: [] };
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
  const baseMeta = { sql, route: trimOrNull(route) || DEFAULT_ENGINE_SPEND_ROUTE, repo: owner && repo ? `${owner}/${repo}` : null, tier: tier || undefined, model: usage.models[0] || CHEAP_MODEL, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, now };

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
      : (usage.costUsd > 0 ? await settleServerSpend({ reserved: false, reason: 'not-configured' }, { ...baseMeta, actualCostUsd: usage.costUsd }) : await recordServerSpend(baseMeta));
    return { settled: false, recorded: Boolean(out && out.recorded), released: false, id: out && out.id != null ? out.id : null, costUsd: out && typeof out.usdEstimated === 'number' ? out.usdEstimated : usage.costUsd, reason: (out && out.reason) || 'ok', usage };
  } catch (err) { // error-ok — ledger settlement must never fail or discard a completed scan
    console.warn('[engine-spend-guard] spend settlement failed (continuing):', redactForLog(err instanceof Error ? err.message : String(err)));
    return { settled: false, recorded: false, released: false, reason: 'settlement-failed', costUsd: usage.costUsd, usage };
  }
}

function sanitizeAiNotCheckedFinding(f, reason) {
  if (!f || typeof f !== 'object') return f;
  return (String(f.rule || '').endsWith(':not-checked') || f.severity === 'info') && typeof f.message === 'string' && KEY_LEAK_RE.test(f.message) ? { ...f, message: reason } : f;
}

/** Annotate a single skipped/not-checked AI module envelope (used for final results and streamed `onModuleEnd`). */
function annotateBudgetBlockedModule(m, guardDecision) {
  if (!guardDecision || !guardDecision.blockedByCeiling || !m || typeof m !== 'object' || !AI_MODULE_SET.has(m.name)) return m;
  if (m.status !== 'skipped' && !m.notChecked) return m;
  const reason = guardDecision.notCheckedReason || 'AI review not checked: daily AI budget reached';
  const nextStatus = m.status === 'failed' ? 'failed' : 'skipped';
  return {
    ...m, status: nextStatus, skipped: nextStatus === 'skipped' ? reason : m.skipped, skipReason: 'ai-unavailable', notChecked: reason,
    ...(Array.isArray(m.notCheckedReasons) ? { notCheckedReasons: [reason] } : {}),
    ...(Array.isArray(m.findings) ? { findings: m.findings.map((f) => sanitizeAiNotCheckedFinding(f, reason)) } : {}),
    ...(Array.isArray(m.details) ? { details: m.details.map((d) => (typeof d === 'string' && KEY_LEAK_RE.test(d) ? `[info] ${reason}` : d)) } : {}),
  };
}

function annotateBudgetBlockedModules(modules, guardDecision) {
  return !guardDecision || !guardDecision.blockedByCeiling || !Array.isArray(modules) ? modules : modules.map((m) => annotateBudgetBlockedModule(m, guardDecision));
}

function annotateBudgetBlockedFindings(findings, guardDecision) {
  if (!guardDecision || !guardDecision.blockedByCeiling || !Array.isArray(findings)) return findings;
  const reason = guardDecision.notCheckedReason || 'AI review not checked: daily AI budget reached';
  return findings.map((f) => (f && typeof f === 'object' && AI_MODULE_SET.has(f.module) ? sanitizeAiNotCheckedFinding(f, reason) : f));
}

module.exports = {
  DEFAULT_ENGINE_SPEND_ROUTE, DEFAULT_ENGINE_ESTIMATE_USD, NO_AI_TIERS,
  decideEngineAiKeyAccess, extractEngineAiCost, settleEngineAiSpend,
  annotateBudgetBlockedModule, annotateBudgetBlockedModules, annotateBudgetBlockedFindings,
};
