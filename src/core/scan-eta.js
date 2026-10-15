'use strict';

/**
 * ETA (move 4, the time-to-verdict contract; onboarding PR 11).
 *
 * The estimate printed before a scan is the MEDIAN of this repository's own
 * measured runs of the same suite in the same mode
 * (`src/core/scan-history.js`), or it is not printed: the line says "not
 * measured yet". Never a typed number.
 *
 * Why: until 2026-10-15 a cold start fell back to a static ms-per-file
 * table, and on a 3-file repository the line read "estimated ~0.5-1.6 s"
 * above a quick run that took 16.6 s of engine time
 * (docs/onboarding-audit/01-measure.md §1.6; 05-synthesis.md copy rule 3:
 * durations come from a measured p50 or read "not measured"). A confident
 * number backed by no measurement is the "reports success while doing
 * nothing" shape wearing a stopwatch (Doctrine #1).
 */

const { runKey } = require('./scan-history');

/** p50 of a non-empty list of numbers (the mean of the middle two when even). */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * @param {{ runs: Object<string, number[]> }} history — from scan-history.loadHistory()
 * @param {{ suite: string, parallel: boolean }} mode
 * @returns {{ p50Ms: number, samples: number } | null} null when this suite has never been measured here
 */
function measuredEta(history, { suite, parallel } = {}) {
  const runs = history && history.runs && history.runs[runKey(suite, parallel)];
  if (!Array.isArray(runs) || runs.length === 0) return null;
  return { p50Ms: Math.round(median(runs)), samples: runs.length };
}

function formatSeconds(ms) {
  const s = ms / 1000;
  return s >= 10 ? `${Math.round(s)}` : s.toFixed(1);
}

/** The ETA clause of the pre-scan line. */
function formatEta(eta) {
  if (!eta) return 'no estimate: not measured on this repository yet';
  return `estimated ~${formatSeconds(eta.p50Ms)} s (median of ${eta.samples} run${eta.samples === 1 ? '' : 's'} here)`;
}

module.exports = { measuredEta, formatEta, median };
