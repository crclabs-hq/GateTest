'use strict';
/**
 * Per-scan hosted AI spend tracker — extends `src/core/budget-tracker.js`
 * (defaults: INPUT_USD_PER_MTOK || 3, OUTPUT_USD_PER_MTOK || 15;
 * claude-fable-5: 10/50 USD per MTok) with AsyncLocalStorage request scoping
 * and per-tier ceilings.
 */

const {
  BudgetTracker: CoreBudgetTracker,
  estimateTokens,
  priceFor,
  INPUT_USD_PER_MTOK,
  OUTPUT_USD_PER_MTOK,
  MODEL_PRICING,
  CHARS_PER_TOKEN,
} = require('../../../src/core/budget-tracker');

const ALS = (() => {
  try {
    return require('node:async_hooks').AsyncLocalStorage;
  } catch {
    return null;
  }
})();

const DEFAULT_MAX_TOKENS = Number(process.env.GATETEST_MAX_TOKENS_PER_SCAN) || 300_000;
const DEFAULT_MAX_USD = Number(process.env.GATETEST_MAX_USD_PER_SCAN) || 12;

class BudgetTracker extends CoreBudgetTracker {
  constructor({ maxTokens = DEFAULT_MAX_TOKENS, maxUsd = DEFAULT_MAX_USD, label = 'scan', byok = false } = {}) {
    super({ maxTokens, maxUsd, label });
    this.byok = byok;
  }

  preflight() {
    if (!this.aborted) return;
    const err = new Error(`Anthropic budget exhausted: ${this.abortReason}`);
    err.code = 'BUDGET_EXCEEDED';
    err.tracker = this.snapshot();
    throw err;
  }

  snapshot() {
    return { ...super.snapshot(), byok: this.byok };
  }
}

const _als = ALS ? new ALS() : null;
const getCurrentTracker = () => (_als ? _als.getStore() || null : null);
const runWithTracker = (tracker, fn) => (_als ? _als.run(tracker, fn) : fn());
const createBudgetTracker = (opts) => new BudgetTracker(opts);

const TIER_CAPS_USD = {
  quick:    Number(process.env.GATETEST_MAX_USD_QUICK)    || 1.5,
  full:     Number(process.env.GATETEST_MAX_USD_FULL)     || 5,
  scan_fix: Number(process.env.GATETEST_MAX_USD_SCAN_FIX) || 30,
  nuclear:  Number(process.env.GATETEST_MAX_USD_NUCLEAR)  || 60,
};

const TIER_TOKEN_CAPS = {
  quick:    Number(process.env.GATETEST_MAX_TOKENS_QUICK)    || 250_000,
  full:     Number(process.env.GATETEST_MAX_TOKENS_FULL)     || 750_000,
  scan_fix: Number(process.env.GATETEST_MAX_TOKENS_SCAN_FIX) || 1_500_000,
  nuclear:  Number(process.env.GATETEST_MAX_TOKENS_NUCLEAR)  || 3_500_000,
};

function capsForTier(tier) {
  const key = typeof tier === 'string' ? tier.toLowerCase() : '';
  if (key in TIER_CAPS_USD) {
    return { tier: key, maxUsd: TIER_CAPS_USD[key], maxTokens: TIER_TOKEN_CAPS[key] };
  }
  return { tier: 'unknown', maxUsd: DEFAULT_MAX_USD, maxTokens: DEFAULT_MAX_TOKENS };
}

function createTrackerForTier(tier, opts = {}) {
  const caps = capsForTier(tier);
  const byok = Boolean(opts.byok);
  return new BudgetTracker({
    ...opts,
    maxUsd: byok ? Infinity : (opts.maxUsd || caps.maxUsd),
    maxTokens: opts.maxTokens || caps.maxTokens,
    label: opts.label || `${caps.tier}-${byok ? 'byok' : 'scan'}`,
    byok,
  });
}

module.exports = {
  BudgetTracker,
  createBudgetTracker,
  createTrackerForTier,
  capsForTier,
  getCurrentTracker,
  runWithTracker,
  estimateTokens,
  INPUT_USD_PER_MTOK,
  OUTPUT_USD_PER_MTOK,
  MODEL_PRICING,
  priceFor,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_USD,
  CHARS_PER_TOKEN,
  TIER_CAPS_USD,
  TIER_TOKEN_CAPS,
};
