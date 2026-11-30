'use strict';

/**
 * WHY A HOSTED RESULT COVERED ONLY PART OF THE REPOSITORY: the one definition (Doctrine 4 and 6).
 *
 * `coverageFieldsOf` is total: it writes the flag and its reason together, so no caller can set one without the other.
 * The reader says what cut it (`truncatedBy`, RepoFilesResult); nothing here infers a cap from a file count alone. Every
 * sentence authored here is on the allowlist in website/app/lib/not-checked-copy.js (customerCoverageReason).
 */

const { partialTreeCounts } = require('./tree-coverage');

function whole(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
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
  const say = (kind, cause) => ({ kind, reason: `${partialTreeCounts({ coverage: { truncated: true, filesAnalysed: scan.filesAnalysed, filesInRepo: scan.filesInRepo } })} (${cause})` });
  if (cut && loaded.archiveFallback) return { kind: 'archive-fallback', reason: String(loaded.archiveFallback.reason) };
  if (cut && (loaded.endMissing === true || loaded.truncatedBy === 'stream-end')) return say('archive-cut', 'the repository archive ended early, so files after that point were not read');
  if (scan.workspaceTruncated) return say('workspace-cap', `scan workspace size cap: ${whole(scan.workspaceDroppedCount) ?? 0} files were not written to the workspace`);
  if (!cut) return { kind: 'result-trim', reason: 'the result was over the size limit, so some details are not shown' }; // nothing about the read
  const cap = whole(scan.cap);
  const read = whole(scan.filesAnalysed);
  // The executor cuts a wider read down to the cap itself, so the cap is the cause when the read filled it, whatever cut the wide read.
  if (cap !== null && (loaded.truncatedBy === 'file-cap' || (read !== null && read >= cap))) return say('file-cap', `per-scan file cap of ${cap}`);
  return say(...(READ_CAUSES[loaded.truncatedBy || ''] || ['read-incomplete', 'the git host read was cut short or some files could not be read']));
}

/** The three result fields, as one spread: `{coverageTruncated, coverageReason, coverageReasonKind}` (both null when nothing was truncated). */
function coverageFieldsOf(loaded, scan) {
  const c = coverageReasonOf(loaded, scan);
  return { coverageTruncated: c !== null, coverageReason: c ? c.reason : null, coverageReasonKind: c ? c.kind : null };
}

module.exports = { coverageFieldsOf, coverageReasonOf };
