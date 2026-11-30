'use strict';

/**
 * The words a queue row's `last_error` carries when the hosted engine child did not finish: WHICH module was in
 * flight and the heap it ran under. One definition, imported by scan-worker.js (scan-queue-store.js is capped, G11).
 * The data comes from the child's own progress signal (cli-engine-runner.js makeProgressTracker, folded into
 * engineMeta by scan-engine-dispatch.ts): nothing is guessed, and a stop with no module signal says so plainly.
 */

const VERBS = Object.freeze({
  'engine:out-of-memory': 'ran out of memory',
  'engine:timeout': 'timed out',
  'engine:crashed': 'crashed',
  'engine:result-too-large': 'produced a result that was too large',
  'engine:memory-budget': 'was deferred for lack of free memory',
  'engine:could-not-start': 'could not start',
});

/** @param {unknown} meta a ScanResult's engineMeta @returns {string} e.g. "engine ran out of memory in module ssrf (heap 512 MB)", or '' */
function engineStopDetail(meta) {
  const m = meta && typeof meta === 'object' ? /** @type {Record<string, any>} */ (meta) : null;
  if (!m || typeof m.engineReason !== 'string' || !(m.engineReason in VERBS)) return '';
  const name = m.inFlightModule && typeof m.inFlightModule.name === 'string' ? m.inFlightModule.name.slice(0, 80) : '';
  const heap = Number.isFinite(m.childHeapMb) && m.childHeapMb > 0 ? ` (heap ${Math.round(m.childHeapMb)} MB)` : '';
  const where = name ? ` in module ${name}` : ' (no module was in flight)';
  return `engine ${VERBS[m.engineReason]}${where}${heap}`;
}

/** The `last_error` text: the detail first (so a length cap never cuts it), then the raw message. */
function withStopDetail(errMsg, scanResult) {
  const detail = engineStopDetail(scanResult && scanResult.engineMeta);
  if (!detail) return errMsg;
  const text = String(errMsg);
  return text.startsWith('[terminal] ') ? `[terminal] ${detail}: ${text.slice(11)}` : `${detail}: ${text}`;
}

module.exports = { engineStopDetail, withStopDetail };
