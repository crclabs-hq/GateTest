/**
 * Engine model selection — CLI/engine-side twin of website/app/lib/engine-models.js.
 * Hybrid: Fable 5 on paid fix tiers, Sonnet 5 on cheap paths, Opus 4.8 wired as
 * single-attempt refusal fallback (GT-F.45 / KI #78, Craig 2026-12-05).
 */

'use strict';

const FIX_MODEL = process.env.GATETEST_FIX_MODEL || 'claude-fable-5';
const CHEAP_MODEL = process.env.GATETEST_CHEAP_MODEL || 'claude-sonnet-5';
const FALLBACK_MODEL = process.env.GATETEST_FALLBACK_MODEL || 'claude-opus-4-8';
const MAX_FALLBACK_RETRIES = 1;

const REFUSAL_TEXT_MARKERS = Object.freeze([
  'I cannot', "I can't", "I'm unable to", "I won't", 'As an AI',
  'I apologize, but I cannot', "I'm sorry, I cannot", "I'm sorry, but I cannot", 'I must decline',
]);
const POLICY_REFUSAL_ERROR_RE = /content[ _-]?policy|policy[ _-]?refusal|safety[ _-]?refusal|output blocked by content filtering|refused by (?:safety|policy|classifier)/i;

const FIX_TIERS = new Set(['scan_fix', 'nuclear', 'forensic']);

// Models a user may explicitly select (CLI --model, MCP `model` arg). On
// CLI/MCP the spend rides the user's own ANTHROPIC_API_KEY (BYOK).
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

function allowedModelIds() {
  return Object.keys(ALLOWED_FIX_MODELS);
}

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

function modelForTier(tier) {
  const key = typeof tier === 'string' ? tier.toLowerCase() : '';
  return FIX_TIERS.has(key) ? FIX_MODEL : CHEAP_MODEL;
}

function needsRefusalFallback(model) {
  return model === 'claude-fable-5' || model === 'claude-mythos-5';
}

function resolveFallbackModel(primaryModel) {
  return FALLBACK_MODEL && primaryModel !== FALLBACK_MODEL ? FALLBACK_MODEL : null;
}

function extractTextFromResponseData(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.text === 'string') return data.text;
  return Array.isArray(data.content)
    ? data.content.filter((b) => b && typeof b.text === 'string' && (b.type === undefined || b.type === 'text')).map((b) => b.text).join('\n')
    : '';
}

function startsWithRefusalMarker(text) {
  const firstLine = typeof text === 'string' ? (text.trim().split(/\r?\n/, 1)[0] || '') : '';
  return Boolean(firstLine) && REFUSAL_TEXT_MARKERS.some((m) => firstLine.startsWith(m));
}

/** Detect a model refusal (`stop_reason === 'refusal'`, refusal payload, policy error, Fable empty content, or refusal prose). */
function isRefusalResponse(response, opts = {}) {
  if (response == null) return false;
  if (typeof response === 'string') return startsWithRefusalMarker(response);
  if (typeof response !== 'object') return false;
  if (response.aiErrorClass === 'refusal' || response.code === 'refusal') return true;
  const data = response.data && typeof response.data === 'object' ? response.data : response;
  if (data.stop_reason === 'refusal' || data.refusal === true) return true;
  if (typeof data.refusal === 'string' && data.refusal.trim()) return true;
  if (data.error && typeof data.error === 'object') {
    const t = String(data.error.type || data.error.code || '').toLowerCase();
    if (t === 'refusal' || t === 'content_policy_violation' || t === 'policy_refusal') return true;
    if (POLICY_REFUSAL_ERROR_RE.test(String(data.error.message || ''))) return true;
  }
  const text = extractTextFromResponseData(data);
  if (startsWithRefusalMarker(text)) return true;
  const status = typeof response.status === 'number' ? response.status : undefined;
  return Boolean(
    needsRefusalFallback(opts.model || data.model) && !data.error && (status === undefined || status === 200)
    && Array.isArray(data.content) && !text.trim() && !data.content.some((b) => b && b.type === 'tool_use'),
  );
}

/** Invoke `primaryModel` and, on refusal only, retry at most once (`MAX_FALLBACK_RETRIES = 1`) on `FALLBACK_MODEL`. */
async function callWithRefusalFallback(opts = {}) {
  const { primaryModel, fallbackModel, invoke, checkBudget, onFallbackResult, detectRefusal = isRefusalResponse } = opts;
  if (typeof primaryModel !== 'string' || !primaryModel.trim()) throw new TypeError('callWithRefusalFallback: primaryModel must be a non-empty string');
  if (typeof invoke !== 'function') throw new TypeError('callWithRefusalFallback: invoke must be a function');

  const runAttempt = async (model, attempt, isFallback) => {
    try {
      const response = await invoke(model, { attempt, isFallback });
      return { response, error: null, refused: Boolean(detectRefusal(response, { model })) };
    } catch (err) {
      if (!detectRefusal(err, { model })) throw err;
      return { response: null, error: err, refused: true };
    }
  };

  const first = await runAttempt(primaryModel, 1, false);
  const attempts = [{ attempt: 1, model: primaryModel, isFallback: false, refused: first.refused }];
  const targetFallback = fallbackModel !== undefined ? fallbackModel : resolveFallbackModel(primaryModel);
  const result = (overrides) => ({
    ok: false, response: first.response, error: first.error, model: primaryModel, primaryModel,
    fallbackModel: targetFallback, retried: false, refused: first.refused, primaryRefused: first.refused,
    fallbackRefused: false, fallbackBlocked: false, fallbackBlockedReason: null, budgetCheck: null,
    ledger: null, attempts, ...overrides,
  });

  if (!first.refused) return result({ ok: true, error: null });
  if (!targetFallback || targetFallback === primaryModel) {
    return result({ fallbackModel: null, fallbackBlocked: true, fallbackBlockedReason: 'same-model' });
  }

  let budgetCheck = null;
  if (typeof checkBudget === 'function') {
    budgetCheck = await checkBudget({ primaryModel, fallbackModel: targetFallback, primaryResponse: first.response, primaryError: first.error });
    if (!budgetCheck || budgetCheck.allowed !== true) {
      const reason = (budgetCheck && budgetCheck.reason) || 'budget-blocked';
      return result({ fallbackBlocked: true, fallbackBlockedReason: reason, budgetCheck: budgetCheck || { allowed: false, reason } });
    }
  }

  const second = await runAttempt(targetFallback, 2, true);
  attempts.push({ attempt: 2, model: targetFallback, isFallback: true, refused: second.refused });
  const ledger = typeof onFallbackResult === 'function'
    ? await onFallbackResult({ primaryModel, fallbackModel: targetFallback, primaryResponse: first.response, fallbackResponse: second.response, fallbackRefused: second.refused, fallbackError: second.error })
    : null;

  return result({
    ok: !second.refused, response: second.response, error: second.error, model: targetFallback,
    retried: true, refused: second.refused, fallbackRefused: second.refused, budgetCheck, ledger,
  });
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
