'use strict';

/**
 * GT-4.6 - per-scan compute meter for the hosted scan paths.
 * Turns a scan's wall clock and the size the worker assigned into the two
 * fields `usage-ledger.recordUsage` persists (`durationMs`, `assignedSize`).
 * The tier table and unit math have one home, src/core/compute-metering-tier.js
 * (reached through usage-compute-meter.js); nothing here re-derives them.
 *
 * Three-state: a measurement that cannot be made is `not_checked` with a
 * reason and contributes NO fields, so the ledger stores NULL, never a fake 0.
 */

const { assignScanComputeTier } = require('./usage-compute-meter');

function notChecked(reason) {
  return { state: 'not_checked', reason, fields: {} };
}

/**
 * @param {{ startedAtMs: number, finishedAtMs: number, fileCount?: number,
 *           totalBytes?: number, requiresBrowser?: boolean }} input
 * @returns {{ state: 'measured'|'partial'|'not_checked', reason: string|null,
 *             fields: { durationMs?: number, assignedSize?: string } }}
 */
function measureScan(input) {
  if (!input || typeof input !== 'object') return notChecked('measureScan input must be an object');
  const { startedAtMs, finishedAtMs } = input;
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(finishedAtMs) || finishedAtMs < startedAtMs) {
    return notChecked('scan wall clock unavailable (start/finish missing or out of order)');
  }
  const fields = { durationMs: Math.round(finishedAtMs - startedAtMs) };
  const sized = assignScanComputeTier({
    fileCount: input.fileCount,
    totalBytes: input.totalBytes,
    requiresBrowser: input.requiresBrowser === true,
  });
  if (sized.status !== 'PASSED') {
    return { state: 'partial', reason: `assigned size not measured: ${sized.reason}`, fields };
  }
  fields.assignedSize = sized.size;
  return { state: 'measured', reason: null, fields };
}

/** Merge a measurement into a usage event without overriding explicit values. */
function withScanMeter(event, input) {
  const m = measureScan(input);
  return { event: { ...m.fields, ...event }, meter: m };
}

/** Total UTF-8 bytes of the files handed to the engine (the meter's size input). */
function bytesOf(files) {
  let n = 0;
  for (const f of files) n += Buffer.byteLength(f.content, 'utf8');
  return n;
}

/**
 * Meter input from a finished ScanResult. The wall clock is the executor's own
 * `duration` for the run; sizes are `filesAnalysed` / `bytesAnalysed`. A result
 * carrying neither size is left undefined so measureScan reports `partial`
 * (duration only) instead of guessing a size. A result with no numeric
 * `duration` is not_checked (NULL columns, never a fake 0).
 */
function meterInputFromScan(scanResult) {
  const r = scanResult && typeof scanResult === 'object' ? scanResult : {};
  return {
    startedAtMs: 0,
    finishedAtMs: Number.isFinite(r.duration) ? r.duration : NaN,
    fileCount: Number.isInteger(r.filesAnalysed) ? r.filesAnalysed : undefined,
    totalBytes: Number.isFinite(r.bytesAnalysed) ? r.bytesAnalysed : undefined,
  };
}

/** Ledger fields (`durationMs`, `assignedSize`) for a finished scan; {} when unmeasurable. */
function meterFieldsOf(scanResult) {
  return withScanMeter({}, meterInputFromScan(scanResult)).event;
}

module.exports = { measureScan, withScanMeter, meterInputFromScan, meterFieldsOf, bytesOf };
