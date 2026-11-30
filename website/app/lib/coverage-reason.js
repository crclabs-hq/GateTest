'use strict';

/**
 * WHY A HOSTED RESULT COVERED ONLY PART OF THE REPOSITORY: the one definition (Doctrine 4 and 6).
 *
 * `coverageTruncated: true` used to carry a reason only for three causes (the archive fallback, the
 * workspace size cap, a trimmed result). The commonest cause, the per-scan file cap, left
 * `coverageReason` null on 2156 of 3192 finished scans (audit 2026-11-30, A4), so the report said
 * "partial" and not why. `coverageReasonOf` is total: truncated in, a specific reason out.
 *
 * `kind` is the machine-readable cause; `reason` is a customer-safe sentence naming the numbers.
 */

const KINDS = Object.freeze(['archive-fallback', 'workspace-cap', 'result-trim', 'file-cap', 'read-incomplete']);

function whole(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

function countsOf(read, total) {
  const r = whole(read);
  const t = whole(total);
  return r !== null && t !== null ? `${r} of ${t} files read` : 'only part of the repository was read';
}

/**
 * @param {{truncated:boolean, archiveFallbackReason?:string|null, workspaceTruncated?:boolean, workspaceDroppedCount?:number,
 *   resultTruncated?:{reason?:unknown}|null, filesAnalysed?:number|null, filesInRepo?:number|null, cap?:number|null}} f
 * @returns {{kind:string, reason:string}|null} null only when nothing was truncated
 */
function coverageReasonOf(f) {
  const resultTrimmed = Boolean(f.resultTruncated);
  if (!f.truncated && !f.workspaceTruncated && !resultTrimmed) return null;
  if (f.archiveFallbackReason) return { kind: 'archive-fallback', reason: String(f.archiveFallbackReason) };
  if (f.workspaceTruncated) {
    return { kind: 'workspace-cap', reason: `${countsOf(f.filesAnalysed, f.filesInRepo)} (scan workspace size cap: ${whole(f.workspaceDroppedCount) ?? 0} files were not written to the workspace)` };
  }
  if (resultTrimmed && !f.truncated) {
    const why = f.resultTruncated && f.resultTruncated.reason ? String(f.resultTruncated.reason) : 'the result was cut to the server size cap';
    return { kind: 'result-trim', reason: why };
  }
  const cap = whole(f.cap);
  const total = whole(f.filesInRepo);
  if (cap !== null && total !== null && total > cap) {
    return { kind: 'file-cap', reason: `${countsOf(f.filesAnalysed, total)} (per-scan file cap of ${cap})` };
  }
  return { kind: 'read-incomplete', reason: `${countsOf(f.filesAnalysed, total)} (the git host read was cut short or some files could not be read)` };
}

/**
 * The customer wording of a stored result's coverage cause. Only an archive-fallback reason is raw host
 * error text (and goes through customerCoverageReason); the others are authored here. A row stored before
 * `coverageReasonKind` existed has a reason and no kind: it was always the archive fallback.
 * @returns {{text:string, short:string, cause:string}|null}
 */
function customerCoverageCause(scanResult) {
  const raw = scanResult && typeof scanResult.coverageReason === 'string' ? scanResult.coverageReason : '';
  if (!raw) return null;
  // eslint-disable-next-line global-require
  const { customerCoverageReason } = require('./not-checked-copy');
  const text = customerCoverageReason(raw);
  const kind = scanResult.coverageReasonKind;
  const archive = !kind || kind === 'archive-fallback';
  // The report already prints "N of M files read" beside the cause, so an authored sentence gives only its parenthetical.
  const short = (!archive && /^[^()]*\(([^()]{1,200})\)$/.exec(text)) ? /^[^()]*\(([^()]{1,200})\)$/.exec(text)[1] : text.slice(0, 240);
  return { text, short, cause: archive ? `the whole-repository archive was not used: ${text.slice(0, 200)}` : short };
}

/** The two result fields, as one spread: `{coverageReason, coverageReasonKind}` (both null when nothing was truncated). */
function coverageFieldsOf(f) {
  const c = coverageReasonOf(f);
  return { coverageReason: c ? c.reason : null, coverageReasonKind: c ? c.kind : null };
}

module.exports = { coverageFieldsOf, coverageReasonOf, customerCoverageCause, KINDS };
