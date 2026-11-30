'use strict';

/**
 * WHY A HOSTED RESULT COVERED ONLY PART OF THE REPOSITORY: the one definition (Doctrine 4 and 6).
 *
 * `coverageTruncated: true` used to carry a reason only for three causes (the archive fallback, the
 * workspace size cap, a trimmed result). The commonest cause, the per-scan file cap, left
 * `coverageReason` null on 2156 of 3192 finished scans (audit 2026-11-30, A4), so the report said
 * "partial" and not why. `coverageFieldsOf` is total: it writes the flag and its reason together, so no
 * caller can set one without the other.
 *
 * The reader says what cut it (`truncatedBy`, RepoFilesResult); nothing here infers a cap from a file count alone.
 * `coverageReasonKind` is the machine-readable cause; `coverageReason` names the numbers. Every sentence authored here
 * is on the allowlist in not-checked-copy.js (customerCoverageReason).
 */

function whole(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

function countsOf(read, total) {
  const r = whole(read);
  const t = whole(total);
  return r !== null && t !== null ? `${r} of ${t} files read` : 'only part of the repository was read';
}

/** What the reader reported -> the stored kind and the authored cause. */
const READ_CAUSES = Object.freeze({
  bytes: ['byte-cap', 'the archive size limit was reached'],
  'archive-files': ['archive-file-cap', 'the archive reader reached its file limit'],
  'per-file-reads': ['per-file-read-cap', 'the whole-repository archive could not be read, and one-by-one reads are limited'],
  'host-tree': ['host-tree', 'the git host listed only part of the repository'],
});

/**
 * @param {{truncated?:boolean, truncatedBy?:string|null, endMissing?:boolean, archiveFallback?:{reason:string}|null}} loaded the
 *   reader's result (RepoFilesResult), whichever host it came from
 * @param {{workspaceTruncated?:boolean, workspaceDroppedCount?:number, resultTruncated?:unknown, filesAnalysed?:number|null,
 *   filesInRepo?:number|null, cap?:number|null}} [scan]
 * @returns {{kind:string, reason:string}|null} null only when nothing was truncated
 */
function coverageReasonOf(loaded, scan = {}) {
  const cut = loaded.truncated === true;
  if (!cut && !scan.workspaceTruncated && !scan.resultTruncated) return null;
  const say = (kind, cause) => ({ kind, reason: `${countsOf(scan.filesAnalysed, scan.filesInRepo)} (${cause})` });
  if (cut && loaded.archiveFallback) return { kind: 'archive-fallback', reason: String(loaded.archiveFallback.reason) };
  if (cut && (loaded.endMissing === true || loaded.truncatedBy === 'stream-end')) return say('archive-cut', 'the repository archive ended early, so files after that point were not read');
  if (scan.workspaceTruncated) return say('workspace-cap', `scan workspace size cap: ${whole(scan.workspaceDroppedCount) ?? 0} files were not written to the workspace`);
  if (!cut) return say('result-trim', 'the result was over the size limit, so some details are not shown');
  const cap = whole(scan.cap);
  const read = whole(scan.filesAnalysed);
  // The executor cuts a wider read down to the cap itself, so the cap is the cause when the read filled it, whatever cut the wide read.
  if (cap !== null && (loaded.truncatedBy === 'file-cap' || (read !== null && read >= cap))) return say('file-cap', `per-scan file cap of ${cap}`);
  return say(...(READ_CAUSES[loaded.truncatedBy || ''] || ['read-incomplete', 'the git host read was cut short or some files could not be read']));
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
  const authored = archive ? null : /^[^()]*\(([^()]{1,200})\)$/.exec(text);
  const short = authored ? authored[1] : text.slice(0, 240);
  return { text, short, cause: archive ? `the whole-repository archive was not used: ${text.slice(0, 200)}` : short };
}

/** The three result fields, as one spread: `{coverageTruncated, coverageReason, coverageReasonKind}` (both null when nothing was truncated). */
function coverageFieldsOf(loaded, scan) {
  const c = coverageReasonOf(loaded, scan);
  return { coverageTruncated: c !== null, coverageReason: c ? c.reason : null, coverageReasonKind: c ? c.kind : null };
}

module.exports = { coverageFieldsOf, coverageReasonOf, customerCoverageCause };
