'use strict';

/**
 * The hosted scan's time plan, in one place (Doctrine #4). A scan has two clocks:
 *
 *   load   - the archive and workspace reads before the engine starts. Bounded by `loadAllowanceMs`
 *            (scan-queue-store.js HOSTED_LOAD_ALLOWANCE_MS); the readers stop at `loadDeadlineMs`.
 *   engine - the modules. Its budget (HOSTED_SCAN_BUDGET_MS) starts when the engine starts, so a slow
 *            load of a large repository no longer shortens it.
 *
 * The total never passes `startTime + engineBudgetMs + loadAllowanceMs`: a load that overran its
 * allowance takes the overrun out of the engine's budget, not out of the worker's wall clock.
 * Measured 2026-11-24 (Tallrig PR 9741): load 27-42 s, engine budget under the old single clock 198-213 s.
 */

/**
 * @param {{ startTime: number, now: number, engineBudgetMs: number, loadAllowanceMs: number }} p
 * @returns {{ loadMs: number, loadDeadlineMs: number, engineDeadlineMs: number, engineBudgetMs: number, totalCeilingMs: number }}
 */
function hostedEngineBudget({ startTime, now, engineBudgetMs, loadAllowanceMs }) {
  const loadDeadlineMs = startTime + loadAllowanceMs;
  const totalCeilingMs = startTime + engineBudgetMs + loadAllowanceMs;
  const engineDeadlineMs = Math.min(now + engineBudgetMs, totalCeilingMs);
  return { loadMs: Math.max(0, now - startTime), loadDeadlineMs, engineDeadlineMs, engineBudgetMs: Math.max(0, engineDeadlineMs - now), totalCeilingMs };
}

module.exports = { hostedEngineBudget };
