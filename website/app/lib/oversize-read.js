'use strict';
/**
 * The bounded read of CHANGED text files that are over the archive reader's per-file limit.
 *
 * WHY (2026-11-21). A file over the per-file limit is never loaded from the archive, so a PR that edits
 * one (Tallrig's docs/STATUS.md, 2.98 MB, is edited by most of its PRs) was "Not judged". Once the
 * changed set is known, each such file is fetched on its own through the host's single-file read
 * (gluecron-client.ts readBlob, which serves both hosts) and handed to the modules like any other file.
 *
 * Bounds (one home, imported): OVERSIZE_READ_MAX_FILES files, OVERSIZE_READ_MAX_FILE_BYTES each,
 * OVERSIZE_READ_MAX_TOTAL_BYTES in all (the base side's reads, which give line attribution, count too).
 * Anything past a bound, or whose fetch fails, stays changed AND unread with a precise reason, never a pass:
 *   oversize-changed-over-cap  the file is over the per-file cap, or the count or total cap was reached
 *   fetch-failed               the host did not hand the file over (or the deadline had passed)
 *   not-readable               it came back as binary
 */

const OVERSIZE_READ_MAX_FILES = 10;
const OVERSIZE_READ_MAX_FILE_BYTES = 8 * 1024 * 1024;
const OVERSIZE_READ_MAX_TOTAL_BYTES = 24 * 1024 * 1024;

const REASON_OVER_CAP = 'oversize-changed-over-cap';
const REASON_FETCH_FAILED = 'fetch-failed';
const REASON_NOT_READABLE = 'not-readable';

/** The words each reason is reported with (gate-verdict.js unreadChangedSentence): the cause, not a guess. */
const REASON_PHRASES = Object.freeze({
  'file-cap': 'the scan file cap',
  [REASON_OVER_CAP]: 'over the per-file read limit',
  [REASON_FETCH_FAILED]: 'the read of the file failed',
  [REASON_NOT_READABLE]: 'binary, or over the per-file limit',
});

const hasNul = (s) => s.slice(0, 8192).indexOf('\0') !== -1;

/**
 * @param {Array<{path:string, headSize:number, baseSize?:number}>} candidates  changed, oversize, text
 * @param {(path:string, side:'head'|'base') => Promise<{state:string, content:string}>} read
 * @param {{maxFiles?:number, maxFileBytes?:number, maxTotalBytes?:number}} [limits]
 * @returns {Promise<{read: Map<string,{content:string, baseContent?:string}>, unread: Map<string,string>}>}
 */
async function readOversizeChanged(candidates, read, limits = {}) {
  const maxFiles = limits.maxFiles ?? OVERSIZE_READ_MAX_FILES;
  const maxFileBytes = limits.maxFileBytes ?? OVERSIZE_READ_MAX_FILE_BYTES;
  const maxTotal = limits.maxTotalBytes ?? OVERSIZE_READ_MAX_TOTAL_BYTES;
  const out = { read: new Map(), unread: new Map() };
  let total = 0;
  let attempted = 0;
  for (const c of [...candidates].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (!(c.headSize <= maxFileBytes) || attempted >= maxFiles || total + c.headSize > maxTotal) {
      out.unread.set(c.path, REASON_OVER_CAP);
      continue;
    }
    attempted++;
    total += c.headSize;
    let head;
    try { head = await read(c.path, 'head'); } catch { head = null; } // error-ok — a failed read is reported as fetch-failed
    if (!head || head.state !== 'ok' || typeof head.content !== 'string' || head.content.length === 0
      || Buffer.byteLength(head.content) > maxFileBytes) {
      out.unread.set(c.path, REASON_FETCH_FAILED);
      continue;
    }
    if (hasNul(head.content)) { out.unread.set(c.path, REASON_NOT_READABLE); continue; }
    const entry = { content: head.content };
    // The base version only attributes lines to the change; without it the whole file counts as changed (loud, honest).
    if (typeof c.baseSize === 'number' && c.baseSize <= maxFileBytes && total + c.baseSize <= maxTotal) {
      total += c.baseSize;
      try {
        const base = await read(c.path, 'base');
        if (base && base.state === 'ok' && typeof base.content === 'string' && base.content.length > 0) entry.baseContent = base.content;
      } catch { /* error-ok — no base text means whole-file attribution, never a pass */ }
    }
    out.read.set(c.path, entry);
  }
  return out;
}

/** The parenthesised cause for a set of unread changed paths: `{reason: count}`. */
function unreadCauseText(byReason) {
  const entries = Object.entries(byReason || {}).filter(([, n]) => Number.isInteger(n) && n > 0);
  if (entries.length === 0) return REASON_PHRASES['file-cap'];
  const phrase = (r) => REASON_PHRASES[r] || REASON_PHRASES['file-cap'];
  if (entries.length === 1) return phrase(entries[0][0]);
  return entries.map(([r, n]) => `${n}: ${phrase(r)}`).join('; ');
}

module.exports = {
  OVERSIZE_READ_MAX_FILES, OVERSIZE_READ_MAX_FILE_BYTES, OVERSIZE_READ_MAX_TOTAL_BYTES,
  REASON_OVER_CAP, REASON_FETCH_FAILED, REASON_NOT_READABLE, REASON_PHRASES,
  readOversizeChanged, unreadCauseText,
};
