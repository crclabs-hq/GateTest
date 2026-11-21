/**
 * Multi-Agent Consensus gate — pure decision logic extracted from
 * /api/scan/fix/route.ts for direct testability (route.ts itself isn't
 * unit-testable in isolation; this mirrors the existing extraction pattern
 * used by budget-tracker.js's capsForTier()).
 *
 * Three conditions all have to hold for consensus to run: the customer
 * asked for it, the tier is Forensic ($399, internal key "nuclear"), and
 * the deployment actually has OPENAI_API_KEY configured. Any other
 * combination falls back to single-agent Claude — never a hard error.
 */

'use strict';

const { hasKnownPrice, priceFor, estimateTokens } = require('./budget-tracker');
const { checkServerSpend, describeNotChecked } = require('./server-spend-guard');

/**
 * @param {Object} opts
 * @param {boolean} opts.consensusRequested — input.consensus === true
 * @param {boolean} opts.tierIsNuclear      — tierForCap === "nuclear"
 * @param {boolean} opts.openAiConfigured   — isOpenAiConfigured()
 * @returns {{ useConsensus: boolean, reason: string|null }}
 *   reason is null when useConsensus is true, else a human-readable
 *   explanation matching the API response's `consensus.skipped.reason` shape.
 */
function resolveConsensusGate({ consensusRequested, tierIsNuclear, openAiConfigured }) {
  const useConsensus = Boolean(consensusRequested) && Boolean(tierIsNuclear) && Boolean(openAiConfigured);
  if (useConsensus) return { useConsensus: true, reason: null };

  if (!consensusRequested) {
    return { useConsensus: false, reason: 'not requested — pass consensus:true on Forensic tier to enable' };
  }
  if (!tierIsNuclear) {
    return { useConsensus: false, reason: 'tier is not nuclear — Multi-Agent Consensus is a Forensic-tier ($399) opt-in' };
  }
  return { useConsensus: false, reason: 'OPENAI_API_KEY not configured on this deployment' };
}

/**
 * The budget side of the second-provider leg (Usage Doctrine Meter 3, rule 9).
 * That leg spends OUR key even on a BYOK request (BYOK covers the primary
 * provider only), so it runs only when all of these hold, and otherwise answers
 * "not checked" with the reason, never silently skipped and never a pass:
 *   1. the model has a price row (unpriced = unknown cost = not run);
 *   2. a per-request tracker is in context (no tracker = no cap = not run);
 *   3. the worst case of this call still fits that tracker's cap;
 *   4. an automatic caller (the only runs the daily ceiling governs, see
 *      server-spend-guard.js) is under the daily ceiling.
 * record() books what the provider reported on the tracker; the route then
 * writes it to the usage ledger (bookExternalSpend).
 *
 * @param {{ tracker: object|null, automatic?: boolean, checkSpend?: Function }} ctx
 */
function buildConsensusMeter({ tracker, automatic = false, checkSpend = checkServerSpend }) {
  return {
    async preflight({ model, systemPrompt, userPrompt, maxTokens }) {
      if (!hasKnownPrice(model)) return { run: false, reason: 'not checked: second model has no price' };
      if (!tracker || typeof tracker.canAffordExternal !== 'function') {
        return { run: false, reason: 'not checked: no budget in context' };
      }
      const rate = priceFor(model);
      const worstCase = (estimateTokens(String(systemPrompt) + String(userPrompt)) / 1e6) * rate.input
        + (Number(maxTokens) / 1e6) * rate.output;
      if (!tracker.canAffordExternal(worstCase)) return { run: false, reason: 'not checked: budget' };
      if (automatic) {
        const check = await checkSpend();
        if (!check.allowed) return { run: false, reason: describeNotChecked(check).message };
      }
      return { run: true, reason: null };
    },
    record({ model, promptTokens, completionTokens, estimated }) {
      tracker.recordExternal({ provider: 'openai', model, inputTokens: promptTokens, outputTokens: completionTokens, estimated });
    },
  };
}

module.exports = { resolveConsensusGate, buildConsensusMeter };
