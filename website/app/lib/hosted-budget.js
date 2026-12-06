'use strict';

/**
 * Hosted scan time plan, in one place (Doctrine #4 / Craig D-AS, 2026-12-05).
 *
 * Two clocks: `load` (HOSTED_LOAD_ALLOWANCE_MS = 90 s) and `engine` (per-tier
 * budget starting when the engine starts). Total never exceeds
 * `startTime + engineBudgetMs + loadAllowanceMs`. Each tier's stuck threshold
 * adds STUCK_MARGIN_MINUTES (6 min = 360 s) so `workerWallClockMs(tier) + 150 s
 * < getStuckScanThresholdMs(tier)` holds for every tier.
 */

const TIER_SCAN_BUDGET_MS = Object.freeze({ quick: 240_000, full: 300_000, scan_fix: 600_000, forensic: 900_000 });
const HOSTED_SCAN_BUDGET_MS = TIER_SCAN_BUDGET_MS.quick;
const HOSTED_LOAD_ALLOWANCE_MS = 90_000;
const WORKER_INFLIGHT_MARGIN_MS = 90_000;
const STUCK_MARGIN_MINUTES = 6;
const STUCK_GRACE_MS = STUCK_MARGIN_MINUTES * 60_000;

const TIER_BUDGET_ALIASES = Object.freeze({
  quick: 'quick', free: 'quick', deterministic: 'quick', quick_shadow: 'quick',
  web: 'quick', wp: 'quick', standard: 'quick', full: 'full',
  scan_fix: 'scan_fix', 'scan+fix': 'scan_fix', 'scan-fix': 'scan_fix', fix: 'scan_fix',
  forensic: 'forensic', nuclear: 'forensic',
});

/** Canonical scan-executor tier aliases mapped to keys of scan-modules `TIERS`. */
const EXECUTOR_TIER_ALIASES = Object.freeze({
  quick: 'quick', full: 'full', scan_fix: 'scan_fix', 'scan+fix': 'scan_fix', 'scan-fix': 'scan_fix',
  forensic: 'nuclear', nuclear: 'nuclear', quick_shadow: 'quick_shadow', deterministic: 'deterministic',
});

/** @param {unknown} tier @param {string} [fallback='quick'] @returns {string} */
function normalizeExecutorTier(tier, fallback = 'quick') {
  if (typeof tier !== 'string') return fallback;
  const key = tier.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(EXECUTOR_TIER_ALIASES, key) ? EXECUTOR_TIER_ALIASES[key] : fallback;
}

/** @param {unknown} tier @returns {'quick'|'full'|'scan_fix'|'forensic'} */
function normalizeBudgetTier(tier) {
  if (typeof tier !== 'string') return 'quick';
  const key = tier.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(TIER_BUDGET_ALIASES, key) ? TIER_BUDGET_ALIASES[key] : 'quick';
}

/** @param {unknown} [tier] @returns {number} */
function getHostedScanBudgetMs(tier) { return TIER_SCAN_BUDGET_MS[normalizeBudgetTier(tier)]; }

/** @param {unknown} [tier] @returns {number} */
function getStuckScanThresholdMinutes(tier) { return Math.ceil(getHostedScanBudgetMs(tier) / 60_000) + STUCK_MARGIN_MINUTES; }

/** @param {unknown} [tier] @returns {number} */
function getStuckScanThresholdMs(tier) { return getStuckScanThresholdMinutes(tier) * 60_000; }

const STUCK_RUNNING_MINUTES = getStuckScanThresholdMinutes('quick');
const STUCK_TIER_MINUTES_MAP = Object.freeze(
  Object.fromEntries(Object.keys(TIER_BUDGET_ALIASES).map((k) => [k, getStuckScanThresholdMinutes(k)]))
);

/** @param {unknown} [tier] @returns {number} */
function workerWallClockMs(tier) {
  return getHostedScanBudgetMs(tier) + HOSTED_LOAD_ALLOWANCE_MS + WORKER_INFLIGHT_MARGIN_MS;
}

/**
 * @param {{ startTime: number, now: number, engineBudgetMs?: number, loadAllowanceMs?: number, tier?: unknown }} p
 * @returns {{ loadMs: number, loadDeadlineMs: number, engineDeadlineMs: number, engineBudgetMs: number, totalCeilingMs: number }}
 */
function hostedEngineBudget({ startTime, now, engineBudgetMs, loadAllowanceMs = HOSTED_LOAD_ALLOWANCE_MS, tier }) {
  const budgetMs = engineBudgetMs !== undefined ? engineBudgetMs : getHostedScanBudgetMs(tier);
  const loadDeadlineMs = startTime + loadAllowanceMs;
  const totalCeilingMs = startTime + budgetMs + loadAllowanceMs;
  const engineDeadlineMs = Math.min(now + budgetMs, totalCeilingMs);
  return {
    loadMs: Math.max(0, now - startTime),
    loadDeadlineMs,
    engineDeadlineMs,
    engineBudgetMs: Math.max(0, engineDeadlineMs - now),
    totalCeilingMs,
  };
}

module.exports = {
  TIER_SCAN_BUDGET_MS, TIER_BUDGET_ALIASES, EXECUTOR_TIER_ALIASES,
  HOSTED_SCAN_BUDGET_MS, HOSTED_LOAD_ALLOWANCE_MS, WORKER_INFLIGHT_MARGIN_MS,
  STUCK_MARGIN_MINUTES, STUCK_GRACE_MS, STUCK_RUNNING_MINUTES, STUCK_TIER_MINUTES_MAP,
  normalizeBudgetTier, normalizeExecutorTier, getHostedScanBudgetMs,
  getStuckScanThresholdMinutes, getStuckScanThresholdMs, workerWallClockMs, hostedEngineBudget,
};
