'use strict';

/**
 * Counts that public marketing copy states, derived and never typed.
 *
 * A walkthrough of the live site (2026-11-21) found one product described
 * with four different numbers: the free scan as "3 modules" on /playground
 * and "4 modules" on /pricing and /compare, "quick" as 42 (the CLI suite) and
 * 4 (the $29 tier), "six tiers" and "the four tiers" on two pages, and
 * the whole catalogue count on a path that runs the Full suite. Every one of
 * those is a number the engine or the tier table already knows.
 *
 * Words: "quick" in public copy means the CLI suite OR the $29 tier, never
 * both, so each constant carries its own name.
 *
 * Plain CJS (like stripe-checkout.js) so tests can require() it and the
 * pages import it; the tier table is read from checkout-tiers.ts.
 */

const siteStats = require('../data/site-stats.json');
const { TIERS } = require('./checkout-tiers.ts');
const { NO_SLOP_GATE_PRODUCT } = require('./no-slop-gate-product');

/** What the hosted free scan really runs: the quick tier minus modules the host refuses to execute (generated: scripts/generate-site-stats.js `hosted.free`). */
const FREE_SCAN_MODULES = siteStats.hosted.free;

/** How many modules the $29 Quick Scan tier is SOLD as (checkout-tiers.ts TIERS.quick.modules). */
const QUICK_TIER_MODULES = TIERS.quick.modules.split(',').length;

/** The CLI's `gatetest --suite quick` size: a different thing from the $29 tier. */
const CLI_QUICK_SUITE_MODULES = siteStats.suites.quick;

const ENTRIES = Object.values(TIERS);

/** One-time repository scan tiers: Quick, Full, Scan + Fix, Forensic. */
const REPO_SCAN_TIER_COUNT = ENTRIES.filter((t) => !t.recurring && t.target !== 'url').length;

/** Monthly plans in the tier table: Continuous and hosted MCP. */
const SUBSCRIPTION_TIER_COUNT = ENTRIES.filter((t) => t.recurring).length;

/**
 * Every monthly plan /pricing lists: the recurring tiers above plus the No-Slop
 * Gate, which is a subscription with its own product module (ADR-011) and no
 * row in the tier table. /developers said "2 subscriptions" beside three cards.
 */
const SUBSCRIPTION_PLAN_COUNT = SUBSCRIPTION_TIER_COUNT + (NO_SLOP_GATE_PRODUCT ? 1 : 0);

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

/** A count as a lower-case word up to ten, digits after. */
function countWordOf(n) {
  return WORDS[n] === undefined ? String(n) : WORDS[n];
}

module.exports = {
  FREE_SCAN_MODULES,
  QUICK_TIER_MODULES,
  CLI_QUICK_SUITE_MODULES,
  REPO_SCAN_TIER_COUNT,
  SUBSCRIPTION_TIER_COUNT,
  SUBSCRIPTION_PLAN_COUNT,
  countWordOf,
};
