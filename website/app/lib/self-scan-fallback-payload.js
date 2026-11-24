'use strict';

/**
 * What GET /api/internal/self-scan-status answers when no live self-scan has
 * been published since this deployment started and the page falls back to the
 * last result committed at build time.
 *
 * The walk of 2026-11-22 read `"gateStatus":"PASSED","scannedAt":"2026-09-14",
 * "source":"fallback"` from this public endpoint: a pass from a fallback,
 * 69 days old, wearing the live field name (Doctrine 1 and 6: a pass that is
 * not current is not checked). The committed result is still reported, but
 * under `lastMeasured`, with its age; `gateStatus` itself says NOT_CHECKED.
 * The home panel (components/HomeSelfScan.tsx) already dates this result and
 * never calls it live; this is the same rule on the wire.
 */

/** The value of `gateStatus` when the answer is not a current measurement. */
const NOT_CHECKED = 'NOT_CHECKED';

/**
 * @param {{ gateStatus?: string, errorCount?: number, warningCount?: number, modulesPassedCount?: number, modulesTotalCount?: number, scannedAt?: string, commitSha?: string }} fb the committed fallback result
 * @param {number} nowMs
 * @param {unknown} [persistence]
 */
function fallbackPayload(fb, nowMs, persistence) {
  const at = Date.parse(fb && fb.scannedAt);
  const ageMinutes = Number.isFinite(at) ? Math.max(0, Math.floor((nowMs - at) / 60000)) : null;
  const days = ageMinutes === null ? null : Math.floor(ageMinutes / 1440);
  return {
    status: 'not-checked',
    gateStatus: NOT_CHECKED,
    source: 'fallback',
    ageMinutes,
    message:
      'No live self-scan has been published since this deployment started. ' +
      `The last measured result is ${days === null ? 'of unknown age' : `${days} day${days === 1 ? '' : 's'} old`} and is not a current pass.`,
    lastMeasured: {
      gateStatus: fb.gateStatus,
      errorCount: fb.errorCount,
      warningCount: fb.warningCount,
      modulesPassedCount: fb.modulesPassedCount,
      modulesTotalCount: fb.modulesTotalCount,
      scannedAt: fb.scannedAt,
      commitSha: fb.commitSha,
    },
    ...(persistence === undefined ? {} : { persistence }),
  };
}

module.exports = { NOT_CHECKED, fallbackPayload };
