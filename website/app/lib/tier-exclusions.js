'use strict';
/**
 * The modules a tier leaves out BY DESIGN: one definition, imported by the
 * dispatcher (to build the engine's --skip-module list) and by the free public
 * comment (to tell a deferral that is the tier's design from one that is a gap).
 * Plain CommonJS so both the TypeScript dispatcher and the JS callback import it.
 */

/** Registry names of every scan module that spends Anthropic budget. The
 *  deterministic tier skips them, so a new AI module is added HERE. */
const AI_ENGINE_MODULES = Object.freeze([
  'aiReview',
  'agentic',
  'architectureDrift',
  'fakeFixDetector',
  'intentVerification',
  'regressionPredictor',
]);

/** The reason src/index.js stamps on a module excluded with --skip-module. */
const SKIP_MODULE_REASON = 'excluded with --skip-module';

/** Modules the tier's own exclusion list removes (quick's list is built from
 *  the live suite by the dispatcher and is never by-design for the free comment). */
function tierExcludedModules(tier) {
  return tier === 'deterministic' ? [...AI_ENGINE_MODULES] : [];
}

/** True when this deferral is the tier's own exclusion: the module is in the
 *  tier's list AND the engine says it was excluded with --skip-module. */
function isTierExclusionDeferral(tier, deferral) {
  return Boolean(deferral) && typeof deferral === 'object'
    && deferral.reason === SKIP_MODULE_REASON
    && !deferral.kind
    && tierExcludedModules(tier).includes(deferral.module);
}

module.exports = { AI_ENGINE_MODULES, SKIP_MODULE_REASON, tierExcludedModules, isTierExclusionDeferral };
