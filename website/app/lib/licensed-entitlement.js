'use strict';
/**
 * Which licensed engine modules a HOSTED run is entitled to (ADR-011, PR C).
 *
 * A licensed module runs only when the run holds the entitlement; otherwise
 * the engine reports it NOT CHECKED (Doctrine #1). On the hosted path the
 * entitlement comes from the scan's tier, never from the network:
 *   full, scan_fix, nuclear/forensic, continuous  -> entitled
 *   quick, deterministic (the free public-repo PR comment), quick_shadow,
 *   the playground and every unauthenticated path  -> not entitled
 *
 * The option the runner reads is `licensedModules: string[]` (registry names).
 *
 * LICENSED_MODULE_IDS is a local copy until src/core/licensed-modules.js
 * (`LICENSED_MODULES = { noSlop: 'no-slop' }`, PR A) is on this branch's base:
 * that file is the home and this list must become an import of it.
 * tests/licensed-entitlement-engine-agreement.test.js fails if the two disagree.
 */

const { NO_SLOP_GATE_USD_PER_MONTH } = require('./no-slop-gate-price');

/** Registry names of the modules that need an entitlement. */
const LICENSED_MODULE_IDS = Object.freeze(['noSlop']);

/** Customer-facing name of each licensed module. */
const LICENSED_LABELS = Object.freeze({ noSlop: 'No-Slop Gate' });

/** Tiers that include every licensed module. */
const ENTITLED_TIERS = Object.freeze(new Set(['full', 'scan_fix', 'forensic', 'nuclear', 'continuous']));

/**
 * @param {string} tier
 * @param {{ entitlements?: string[] }} [opts]  entitlements a verified API key carries ('no-slop')
 * @returns {string[]}
 */
function licensedModulesForTier(tier, opts = {}) {
  if (ENTITLED_TIERS.has(tier)) return [...LICENSED_MODULE_IDS];
  const held = Array.isArray(opts.entitlements) ? opts.entitlements : [];
  return held.includes('no-slop') ? ['noSlop'] : [];
}

/** @param {unknown} f a ranked finding */
function isLicensedFinding(f) {
  return Boolean(f) && typeof f === 'object' && LICENSED_MODULE_IDS.includes(f.module);
}

/** Why a licensed module was not checked, for the reader. */
function notCheckedReason(tier) {
  const t = tier === 'deterministic' ? 'the free public-repository comment' : tier === 'quick' ? 'Quick' : `the ${tier || 'this'} tier`;
  return `not included in ${t}: included in Full and above, or ${NO_SLOP_GATE_USD_PER_MONTH}/mo per org`;
}

/**
 * The record a job stores next to modulesRequested / modulesRan /
 * modulesNotChecked: what the run was entitled to, and what it therefore did
 * not check, with the reason.
 * @param {string} tier
 * @param {string[]} licensed  the entitlement the run carried
 */
function entitlementMeta(tier, licensed) {
  const held = Array.isArray(licensed) ? licensed : [];
  const missing = LICENSED_MODULE_IDS.filter((m) => !held.includes(m));
  return {
    licensedModules: held,
    licensedNotChecked: missing.map((m) => ({ module: m, label: LICENSED_LABELS[m] || m, reason: notCheckedReason(tier) })),
  };
}

/** One sentence per licensed module a run did not check ("noSlop: not checked (No-Slop Gate)"). */
function licensedNotCheckedLines(engineMeta) {
  const list = engineMeta && Array.isArray(engineMeta.licensedNotChecked) ? engineMeta.licensedNotChecked : [];
  return list.map((e) => `${e.module} — not checked (${e.label}, $${NO_SLOP_GATE_USD_PER_MONTH}/mo per org; included in Full and above)`);
}

module.exports = {
  LICENSED_MODULE_IDS,
  LICENSED_LABELS,
  ENTITLED_TIERS,
  licensedModulesForTier,
  isLicensedFinding,
  entitlementMeta,
  licensedNotCheckedLines,
};
