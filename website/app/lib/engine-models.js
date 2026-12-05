/**
 * Engine model selection — the single source of truth for which Claude model
 * the AI layer uses, by tier. (Craig 2026-07-07 — "Hybrid: Fable on paid fix
 * tiers." Craig 2026-07-10 — "Upgrade everything to Sonnet 5"; user-selectable
 * model + BYOK.)
 *
 * The 125-module deterministic scan uses ZERO Claude tokens — the model choice
 * here only affects the AI layer (auto-fix, per-finding diagnosis, pair-review,
 * cross-finding correlation, executive summary). We put the most capable model
 * where the price funds it, and keep the cheaper model on free/high-volume paths.
 *
 *   FIX_MODEL   (Fable 5)   → paid fix tiers: scan_fix ($199), nuclear/forensic ($399)
 *   CHEAP_MODEL (Sonnet 5)  → everything else: guidance, on-site chat, $29/$99 scan review, trainers
 *   FALLBACK_MODEL (Opus 4.8)→ WIRED single-attempt refusal fallback (GT-F.45 / KI #78, Craig 2026-12-05).
 *     Retries at most once via `callWithRefusalFallback` / `executeWithFallbackRetry`
 *     under `server-spend-guard` (tier + daily cap, fail-closed, ledger row written).
 *
 * Fable is ~3.3x Sonnet per token ($10/$50 vs $3/$15 per MTok); the paid-tier
 * budget caps in budget-tracker.js were raised to fund deeper analysis, and that
 * tracker prices each call at the model that actually ran it.
 *
 * Data-retention note: Fable 5 is unavailable under zero-data-retention. Craig
 * confirmed the org is on standard 30-day retention 2026-07-07. If that ever
 * changes, set GATETEST_FIX_MODEL=claude-sonnet-5 (or =claude-opus-4-8) to
 * flip the paid tiers off Fable with no code change.
 */

'use strict';

const FIX_MODEL = process.env.GATETEST_FIX_MODEL || 'claude-fable-5';
const CHEAP_MODEL = process.env.GATETEST_CHEAP_MODEL || 'claude-sonnet-5';
const FALLBACK_MODEL = process.env.GATETEST_FALLBACK_MODEL || 'claude-opus-4-8';
const {
  MAX_FALLBACK_RETRIES,
  REFUSAL_TEXT_MARKERS,
  isRefusalResponse,
  callWithRefusalFallback: coreCallWithRefusalFallback,
} = require('../../../src/core/engine-models');

// The support agent (lib/support/engine.js), Craig 2026-10-22: "a cheaper
// model answers first; hard questions escalate" to the top Opus. Fixed ids,
// no env override: the pair is Craig's decision, and the support budget
// (lib/support/budget.js) prices every call from these exact ids.
const SUPPORT_MODEL = 'claude-haiku-5-5';
const SUPPORT_ESCALATION_MODEL = 'claude-opus-5-5';

// Tiers whose deliverable is deep enough (and priced high enough) to fund Fable.
const FIX_TIERS = new Set(['scan_fix', 'nuclear', 'forensic']);

/**
 * Models a user may explicitly select for fix/explain operations (CLI --model,
 * MCP `model` arg, website `model` field). BYOK: on CLI/MCP the spend rides
 * the user's own ANTHROPIC_API_KEY, so any allowed choice is their budget.
 */
const ALLOWED_FIX_MODELS = Object.freeze({
  'claude-sonnet-5': {
    label: 'default — fastest, cheapest',
    aliases: Object.freeze(['sonnet', 'sonnet-5']),
  },
  'claude-opus-5': {
    label: 'deeper reasoning, about half the cost of the top tier',
    aliases: Object.freeze(['opus', 'opus-5']),
  },
  'claude-opus-4-8': {
    label: 'previous-generation deep-reasoning tier',
    aliases: Object.freeze(['opus-4-8', 'opus-4.8']),
  },
  'claude-fable-5': {
    label: 'most capable, ~3.3x the default cost',
    aliases: Object.freeze(['fable', 'fable-5']),
  },
});

/** @returns {string[]} the exact model ids a user may select */
function allowedModelIds() {
  return Object.keys(ALLOWED_FIX_MODELS);
}

/**
 * Resolve a user-supplied model name (exact id or alias, case-insensitive)
 * against the allow-list.
 * @param {unknown} raw
 * @returns {{ok: true, model: string} | {ok: false, error: string}}
 */
function resolveModelChoice(raw) {
  const ids = allowedModelIds();
  const error =
    `Unknown model ${JSON.stringify(raw)}. Allowed: ${ids.join(', ')} ` +
    `(aliases: ${ids.map((id) => ALLOWED_FIX_MODELS[id].aliases[0]).join(', ')}).`;
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error };
  const wanted = raw.trim().toLowerCase();
  for (const id of ids) {
    if (id === wanted || ALLOWED_FIX_MODELS[id].aliases.includes(wanted)) {
      return { ok: true, model: id };
    }
  }
  return { ok: false, error };
}

/**
 * @param {string} tier 'quick' | 'full' | 'scan_fix' | 'nuclear' | 'forensic'
 * @returns {string} the Claude model id to use for the AI layer at this tier
 */
function modelForTier(tier) {
  const key = typeof tier === 'string' ? tier.toLowerCase() : '';
  return FIX_TIERS.has(key) ? FIX_MODEL : CHEAP_MODEL;
}

/** True when the given model needs Fable's refusal-fallback wrapping. */
function needsRefusalFallback(model) {
  return model === 'claude-fable-5' || model === 'claude-mythos-5';
}

function resolveFallbackModel(primaryModel) {
  return FALLBACK_MODEL && primaryModel !== FALLBACK_MODEL ? FALLBACK_MODEL : null;
}

function callWithRefusalFallback(opts = {}) {
  const fallbackModel = opts.fallbackModel !== undefined ? opts.fallbackModel : resolveFallbackModel(opts.primaryModel);
  return coreCallWithRefusalFallback({ ...opts, fallbackModel });
}

// Editor-facing depth tiers (vscode-extension `gatetest.fixDepth`). The
// extension exposes "standard | deep" instead of model ids so no vendor or
// model name reaches a Marketplace visitor; the mapping lives HERE, beside the
// allow-list, so the ids keep one home. `deep` is the engine's fix-tier model
// (GATETEST_FIX_MODEL overrides it, exactly as for the paid fix tiers).
const FIX_DEPTHS = Object.freeze({
  standard: Object.freeze({ model: CHEAP_MODEL, label: "the engine's default model for fixes" }),
  deep: Object.freeze({ model: FIX_MODEL, label: 'the most capable (slower, roughly 3x the cost per token)' }),
});

function modelForDepth(depth) {
  const key = typeof depth === 'string' && depth.trim() ? depth.trim().toLowerCase() : 'standard';
  if (!FIX_DEPTHS[key]) {
    return { ok: false, error: `Unknown fix depth ${JSON.stringify(depth)}. Allowed: ${Object.keys(FIX_DEPTHS).join(', ')}.` };
  }
  return { ok: true, depth: key, model: FIX_DEPTHS[key].model };
}

module.exports = {
  FIX_MODEL,
  CHEAP_MODEL,
  FALLBACK_MODEL,
  MAX_FALLBACK_RETRIES,
  REFUSAL_TEXT_MARKERS,
  SUPPORT_MODEL,
  SUPPORT_ESCALATION_MODEL,
  FIX_TIERS,
  ALLOWED_FIX_MODELS,
  allowedModelIds,
  resolveModelChoice,
  modelForTier,
  FIX_DEPTHS,
  modelForDepth,
  needsRefusalFallback,
  resolveFallbackModel,
  isRefusalResponse,
  callWithRefusalFallback,
};
