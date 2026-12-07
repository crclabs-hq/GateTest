'use strict';
/**
 * Compatibility shim — field-measured rule demotion and GT-S.16 telemetry
 * poisoning guards are absorbed into src/core/rule-standing.js (GT-S.12 /
 * ADR-015 section 4) so rule standing and demotions have one home.
 */

const standing = require('./rule-standing');

module.exports = {
  loadDemotions: standing.loadDemotions,
  applyDemotion: standing.applyDemotion,
  activeDemotionCount: standing.activeDemotionCount,
  evaluateTelemetryDemotion: standing.evaluateTelemetryDemotion,
  getProtectedSecurityFamily: standing.getProtectedSecurityFamily,
  isProtectedSecurityFamily: standing.isProtectedSecurityFamily,
  MIN_DISTINCT_ORGS: standing.MIN_DISTINCT_ORGS,
  PROTECTED_DEMOTION_FAMILIES: standing.PROTECTED_DEMOTION_FAMILIES,
  _resetCache: standing._resetDemotionCache,
  DEFAULT_PATH: standing.DEFAULT_DEMOTION_PATH,
};
