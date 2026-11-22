// Single source of truth for the public module count.
//
// Why this exists: every customer-facing surface (Hero, Pricing,
// compare/* pages, OG metadata, Stripe receipts, GitHub Marketplace
// listing) historically hardcoded its own count. Counts drifted —
// landing said 67, OG said 90, comparison-row said 22, while the
// CLI shipped 102. Customers caught the contradiction.
//
// Now: everyone imports TOTAL_MODULES (or the helper text builders)
// from here. There is exactly one number to update when modules
// land or retire.
//
// Verification — keep these in sync (manual but cheap, asserted by
// integration tests / build-time guard once the lazy lookup lands):
//   1. `node bin/gatetest.js --list | grep -cE '^  [a-zA-Z]'`
//   2. `totalModuleCount()` from website/app/components/howitworks/modules-data.ts
//   3. TOTAL_MODULES constant below.
//
// Last verified: 2026-05-27 (the count was 124 then).

import { totalModuleCount } from "@/app/components/howitworks/modules-data";
import siteStats from "@/app/data/site-stats.json";

/**
 * The number GateTest publishes. Computed at module-load time from the
 * `modules-data.ts` catalogue (the same data that drives /how-it-works).
 * If the catalogue and the CLI ever drift, the catalogue is the public
 * source of truth — fix the catalogue, the website auto-updates.
 */
export const TOTAL_MODULES: number = totalModuleCount();

/**
 * How many modules the hosted $99 Full Scan (and Scan + Fix) actually runs:
 * the engine's `full` suite (website/app/lib/scan-engine-dispatch.ts). It is
 * NOT TOTAL_MODULES — live-URL, WordPress and mutation modules need a
 * deployed site or a CI runner, and the dormant live probes run in no suite
 * (Craig 2026-10-01: "fix the full scan [N] modules wording").
 *
 * Generated: scripts/generate-site-stats.js counts the suite from a real
 * `gatetest --list` run into website/app/data/site-stats.json.
 */
export const FULL_SCAN_MODULES: number = siteStats.suites.full;

/**
 * What the HOSTED Full Scan and Scan + Fix actually run: the engine `full`
 * suite minus the modules the hosted engine refuses to execute because they run
 * the customer's own code (HOSTED_UNSAFE_MODULES in cli-engine-runner.js). The
 * engine suite (FULL_SCAN_MODULES) is the CLI / Action number; this is the
 * number a hosted customer is sold. Generated into site-stats.json `hosted`.
 */
export const HOSTED_FULL_SCAN_MODULES: number = siteStats.hosted.full;

/** The hosted Forensic scan: the engine `nuclear` suite minus the same modules. */
export const HOSTED_FORENSIC_SCAN_MODULES: number = siteStats.hosted.nuclear;

/** The modules the sold $29 Quick Scan runs (site-stats `hosted.quickTierSold`, counted from TIERS.quick.modules). */
export const HOSTED_QUICK_TIER_MODULES: number = siteStats.hosted.quickTierSold;
