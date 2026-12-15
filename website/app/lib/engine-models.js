'use strict';
/**
 * Hosted engine model selection — re-exports the canonical model table and
 * refusal-fallback wiring (GT-F.45) from `src/core/engine-models.js`
 * (FIX_MODEL = claude-fable-5, CHEAP_MODEL = claude-sonnet-5,
 * FALLBACK_MODEL = claude-opus-4-8; org on standard 30-day retention) and adds
 * the hosted support-agent pair.
 */

const core = require('../../../src/core/engine-models');

// Support agent (lib/support/engine.js): fixed ids priced by lib/support/budget.js.
const SUPPORT_MODEL = 'claude-haiku-5-5';
const SUPPORT_ESCALATION_MODEL = 'claude-opus-5-5';

module.exports = {
  ...core,
  SUPPORT_MODEL,
  SUPPORT_ESCALATION_MODEL,
};
