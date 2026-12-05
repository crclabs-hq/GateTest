'use strict';
/**
 * The one definition of a hosted scan's RUNTIME (Doctrine #4).
 *
 * `scan_queue.started_at` is stamped on every claim and a requeue keeps the old value, and
 * `completed_at` is also stamped on rows that never ran (a superseded queued row, a coalesced
 * twin that took another run's result). So `completed_at - started_at` on a raw row can be
 * retry backoff or queue wait, not scan time. A duration is a runtime only when:
 *   - status is 'done' (a requeued, dead or not_checked row has no finished attempt), and
 *   - the row is not a coalesced twin (`metadata.coalescedFrom`: it borrowed a result), and
 *   - both stamps exist and completed_at is not before started_at.
 * `started_at` is the LAST claim (each claim restamps it), so a retried row measures its last
 * attempt only. Everything else is null, never 0: "not run" is not "ran instantly".
 */

function toMs(v) {
  if (v === null || v === undefined || v === '') return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function readMetadata(m) {
  if (m && typeof m === 'object') return m;
  if (typeof m !== 'string') return null;
  try { return JSON.parse(m); } catch { return null; }
}

/** @returns {number|null} milliseconds the finishing attempt ran, or null when the row did not run. */
function scanRuntimeMs(row) {
  if (!row || row.status !== 'done') return null;
  const meta = readMetadata(row.metadata);
  if (meta && meta.coalescedFrom !== undefined && meta.coalescedFrom !== null) return null;
  const start = toMs(row.started_at);
  const end = toMs(row.completed_at);
  if (start === null || end === null || end < start) return null;
  return end - start;
}

/** The row with `run_ms` added (null when it did not run); a null row stays null. */
function withRunMs(row) {
  return row ? { ...row, run_ms: scanRuntimeMs(row) } : row;
}

module.exports = { scanRuntimeMs, withRunMs };
