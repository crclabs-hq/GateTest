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
 * The module ids and the entitlement string are imported from
 * src/core/licensed-modules-catalog.js (the engine's browser-safe home,
 * re-exported by src/core/licensed-modules.js); nothing is copied.
 */

const { NO_SLOP_GATE_USD_PER_MONTH } = require('./no-slop-gate-product');
const { LICENSED_MODULES } = require('../../../src/core/licensed-modules-catalog');

/** Registry names of the modules that need an entitlement. */
const LICENSED_MODULE_IDS = Object.freeze(Object.keys(LICENSED_MODULES));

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
  return LICENSED_MODULE_IDS.filter((id) => held.includes(LICENSED_MODULES[id]));
}

/**
 * The entitlement of one queued (worker) run: the ONE place the decision lives.
 * A Continuous subscription entitles every push; otherwise the scan's tier
 * decides. Repository visibility never revokes it: a paying customer's scan of
 * a public repo still runs the module and shows the findings on their own
 * status page. Only the free public-repo PR COMMENT hides them
 * (github-callback.js planPublicPrComment), and the free path is the
 * deterministic tier with no subscription, which the tier already leaves
 * unentitled.
 * @param {{ tier: string, continuous?: boolean, entitlements?: string[] }} run
 */
function licensedModulesForRun({ tier, continuous = false, entitlements }) {
  return licensedModulesForTier(continuous ? 'continuous' : tier, entitlements ? { entitlements } : undefined);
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
 * Paid-pack entitlement metadata attached to hosted scan engineMeta (GT-S.28).
 * Fail-closed: any non-'ok' reader status records empty packEntitlements and
 * `packEntitlementsStatus: 'not_checked'` with the reason.
 */
function packEntitlementMeta(packResult) {
  if (!packResult || typeof packResult !== 'object') return {};
  if (packResult.status === 'ok' && Array.isArray(packResult.entitlements)) {
    return { packEntitlements: [...packResult.entitlements], packEntitlementsStatus: 'ok' };
  }
  return {
    packEntitlements: [],
    packEntitlementsStatus: 'not_checked',
    packEntitlementsReason: typeof packResult.reason === 'string' && packResult.reason ? packResult.reason : 'not checked: entitlement store unavailable',
  };
}

/**
 * The record a job stores next to modulesRequested / modulesRan /
 * modulesNotChecked: what the run was entitled to, and what it therefore did
 * not check, with the reason.
 * @param {string} tier
 * @param {string[]} licensed  the entitlement the run carried
 * @param {{ packEntitlements?: { status?: string, entitlements?: string[], reason?: string|null } }} [opts]
 */
function entitlementMeta(tier, licensed, opts) {
  const held = Array.isArray(licensed) ? licensed : [];
  const missing = LICENSED_MODULE_IDS.filter((m) => !held.includes(m));
  return {
    licensedModules: held,
    licensedNotChecked: missing.map((m) => ({ module: m, label: LICENSED_LABELS[m] || m, reason: notCheckedReason(tier) })),
    ...(opts && opts.packEntitlements ? packEntitlementMeta(opts.packEntitlements) : {}),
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
  licensedModulesForRun,
  isLicensedFinding,
  packEntitlementMeta,
  entitlementMeta,
  licensedNotCheckedLines,
};
