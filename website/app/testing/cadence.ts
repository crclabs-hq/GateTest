/**
 * The arena's injection cadence, MEASURED from the cycles the page shows.
 *
 * /testing used to say "Every 2 hours" in its title, lede and empty state.
 * The injector's schedule lives in the arena repository's own workflow, not
 * in this repository, so the page cannot read it; a typed number is a claim
 * nothing checks. The honest source is the data in front of the reader: the
 * gaps between the injection times of the cycles listed. No schedule is
 * asserted; if the newest cycle is much older than the usual gap the page
 * says the loop looks stopped (Doctrine 1: never report a running loop that
 * is not running).
 *
 * Pure and React-free so tests/testing-cadence.test.js drives it directly.
 */

/** A newest cycle older than this many usual gaps reads as a stopped loop. */
export const STALLED_AFTER_GAPS = 3;

export interface ObservedCadence {
  /** How many gaps between consecutive injections the median was taken over. */
  gaps: number;
  /** Median gap between consecutive injections, in ms; null with fewer than two cycles. */
  medianGapMs: number | null;
  /** Age of the newest injection, in ms (never negative); null with no valid timestamp. */
  latestAgeMs: number | null;
  /** True when the newest injection is older than STALLED_AFTER_GAPS usual gaps. */
  stalled: boolean;
}

/**
 * @param injectedAt ISO timestamps of injections (any order; invalid ones are ignored)
 * @param now epoch ms (injected so tests do not depend on the clock)
 */
export function observedCadence(injectedAt: string[], now: number = Date.now()): ObservedCadence {
  const times = injectedAt
    .map((iso) => new Date(iso).getTime())
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => b - a);
  const latestAgeMs = times.length > 0 ? Math.max(0, now - times[0]) : null;
  const gaps: number[] = [];
  for (let i = 0; i + 1 < times.length; i += 1) gaps.push(times[i] - times[i + 1]);
  gaps.sort((a, b) => a - b);
  const medianGapMs = gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)] : null;
  const stalled = medianGapMs !== null && medianGapMs > 0 && latestAgeMs !== null && latestAgeMs > STALLED_AFTER_GAPS * medianGapMs;
  return { gaps: gaps.length, medianGapMs, latestAgeMs, stalled };
}
