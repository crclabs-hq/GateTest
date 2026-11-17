'use strict';

/**
 * The one way a hosted scan route fetches the live page under a wall-clock
 * deadline (Doctrine #4; audit 2026-11-16, ADR-018 section 1).
 *
 * Before: the web route raced `fetchLivePage` against its deadline but the read
 * kept running behind the race, and the two wp routes and the web stream route
 * had no deadline at all, so a target that sent headers and then trickled its
 * body held the request (and its memory) as long as it liked. Now the
 * deadline's expiry ABORTS the underlying read (src/core/bounded-body.js
 * cancels the stream), on every route, through this one function.
 *
 * Resolves to the page, or null (the modules that read the page say not
 * checked): never throws, never outlives the deadline.
 */

const { createDeadline, resolveWebScanBudgetMs, perPageTimeoutMs } = require('./web-scan-budget');
const { fetchLivePage } = require('./live-scan-config');

/**
 * @param {string} targetUrl
 * @param {{ deadline?: ReturnType<typeof createDeadline>, budgetMs?: number, timeoutMs?: number, fetchOpts?: object }} [opts]
 *   `deadline`: the route's own deadline (the web route shares it with the rest of
 *   the scan); without one a deadline of `budgetMs` (default: the web-scan budget) is made and disposed here.
 */
async function fetchLivePageUnderDeadline(targetUrl, opts = {}) {
  const own = !opts.deadline;
  const budgetMs = opts.budgetMs || resolveWebScanBudgetMs();
  const deadline = opts.deadline || createDeadline(budgetMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadline.remainingMs());
  try {
    return await deadline.raceOr(
      fetchLivePage(targetUrl, {
        timeoutMs: opts.timeoutMs || perPageTimeoutMs(deadline.budgetMs),
        ...(opts.fetchOpts || {}),
        signal: controller.signal,
      }),
      null,
    );
  } finally {
    clearTimeout(timer);
    // The race can end first (the deadline's own timer fires before ours): abort here so
    // an abandoned read is cancelled, never left running. No-op when the fetch already finished.
    controller.abort();
    if (own) deadline.dispose();
  }
}

module.exports = { fetchLivePageUnderDeadline };
