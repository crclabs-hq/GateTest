'use strict';

/**
 * The hosted scan's time plan, in one place (Doctrine #4).
 *
 * A scan has two clocks:
 *   load   - archive and workspace reads before the engine starts. Bounded by
 *            `HOSTED_LOAD_ALLOWANCE_MS` (90 s); readers stop at `loadDeadlineMs`.
 *   engine - the modules. Its tier budget (`getHostedScanBudgetMs(tier)`, D-AS)
 *            starts when the engine starts, so a slow load of a large repository
 *            no longer shortens it.
 *
 * The total never passes `startTime + engineBudgetMs + loadAllowanceMs`: a load
 * that overruns its allowance takes the overrun out of the engine's budget, not
 * out of the worker's wall clock.
 *
 * Every tier's stuck-scan threshold is derived from its own budget plus the
 * shared headroom margin (`STUCK_MARGIN_MINUTES` = 6 min = 360 s, covering load
 * allowance 90 s + one in-flight module 120 s + worker kill grace 150 s = 360 s
 * ceiling, with `workerWallClockMs(tier) + 150 s < stuckThreshold(tier)`).
 * A legitimate Forensic (900 s) scan is never reclaimed early as stuck, while a
 * genuinely stalled Quick (240 s) scan is reclaimed promptly after 10 min.
 */

/** Canonical per-tier hosted engine time budgets in milliseconds (Craig D-AS, 2026-12-05). */
const TIER_SCAN_BUDGET_MS = Object.freeze({
  quick: 240_000,
  full: 300_000,
  scan_fix: 600_000,
  forensic: 900_000,
});

/** Default / Quick hosted scan engine budget in ms (kept exported for backwards compatibility). */
const HOSTED_SCAN_BUDGET_MS = TIER_SCAN_BUDGET_MS.quick;

/** Archive and workspace load allowance in ms, taken before the engine clock starts. */
const HOSTED_LOAD_ALLOWANCE_MS = 90_000;

/** Extra wall-clock margin for one in-flight module in the isolated scan child process. */
const WORKER_INFLIGHT_MARGIN_MS = 90_000;

/**
 * Minutes a scan may run PAST its tier budget before its queue row is called orphaned.
 * Covers archive load allowance (90 s) + one in-flight module (120 s) + worker kill grace (150 s).
 */
const STUCK_MARGIN_MINUTES = 6;
const STUCK_GRACE_MS = STUCK_MARGIN_MINUTES * 60_000;

/** Canonical tier names and accepted aliases mapped to a key of TIER_SCAN_BUDGET_MS. */
const TIER_BUDGET_ALIASES = Object.freeze({
  quick: 'quick',
  free: 'quick',
  deterministic: 'quick',
  quick_shadow: 'quick',
  web: 'quick',
  wp: 'quick',
  standard: 'quick',
  full: 'full',
  scan_fix: 'scan_fix',
  'scan+fix': 'scan_fix',
  'scan-fix': 'scan_fix',
  fix: 'scan_fix',
  forensic: 'forensic',
  nuclear: 'forensic',
});

/**
 * Normalise any tier or alias to one of `'quick' | 'full' | 'scan_fix' | 'forensic'`.
 * Unknown, missing or non-string values safely default to `'quick'`.
 *
 * @param {unknown} tier
 * @returns {'quick'|'full'|'scan_fix'|'forensic'}
 */
function normalizeBudgetTier(tier) {
  if (typeof tier !== 'string') return 'quick';
  const key = tier.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(TIER_BUDGET_ALIASES, key)
    ? TIER_BUDGET_ALIASES[key]
    : 'quick';
}

/**
 * Hosted scan engine time budget in milliseconds for a tier or alias.
 * Defaults safely to Quick (240_000 ms) for unknown or missing tiers.
 *
 * @param {unknown} [tier]
 * @returns {number}
 */
function getHostedScanBudgetMs(tier) {
  return TIER_SCAN_BUDGET_MS[normalizeBudgetTier(tier)];
}

/**
 * Stuck-scan reclamation threshold in whole minutes for a tier or alias.
 * Always strictly above the tier's budget by STUCK_MARGIN_MINUTES.
 *
 * @param {unknown} [tier]
 * @returns {number}
 */
function getStuckScanThresholdMinutes(tier) {
  return Math.ceil(getHostedScanBudgetMs(tier) / 60_000) + STUCK_MARGIN_MINUTES;
}

/**
 * Stuck-scan reclamation threshold in milliseconds for a tier or alias.
 *
 * @param {unknown} [tier]
 * @returns {number}
 */
function getStuckScanThresholdMs(tier) {
  return getStuckScanThresholdMinutes(tier) * 60_000;
}

/** Default / Quick stuck-running threshold in minutes (10 min = 4 min budget + 6 min margin). */
const STUCK_RUNNING_MINUTES = getStuckScanThresholdMinutes('quick');

/**
 * Frozen map of every recognised tier/alias name to its stuck threshold in minutes,
 * bound as JSONB in scan_queue SQL so per-row tier determines its own threshold with
 * zero duplicated literals.
 */
const STUCK_TIER_MINUTES_MAP = Object.freeze(
  Object.fromEntries(
    Object.keys(TIER_BUDGET_ALIASES).map((k) => [k, getStuckScanThresholdMinutes(k)])
  )
);

/**
 * Child-process wall-clock cap for a tier: engine budget + load allowance + one in-flight module.
 * Stays strictly inside `getStuckScanThresholdMs(tier) - 150_000` (worker kill grace included).
 *
 * @param {unknown} [tier]
 * @returns {number}
 */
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
  TIER_SCAN_BUDGET_MS,
  TIER_BUDGET_ALIASES,
  HOSTED_SCAN_BUDGET_MS,
  HOSTED_LOAD_ALLOWANCE_MS,
  WORKER_INFLIGHT_MARGIN_MS,
  STUCK_MARGIN_MINUTES,
  STUCK_GRACE_MS,
  STUCK_RUNNING_MINUTES,
  STUCK_TIER_MINUTES_MAP,
  normalizeBudgetTier,
  getHostedScanBudgetMs,
  getStuckScanThresholdMinutes,
  getStuckScanThresholdMs,
  workerWallClockMs,
  hostedEngineBudget,
};
