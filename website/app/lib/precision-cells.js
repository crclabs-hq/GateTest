'use strict';

/**
 * Compact rendering of head-to-head cells. A tool that was not measured or not
 * run carries a full reason sentence in its cell; repeated in sixteen rows it
 * crushed the table to ~90px columns. Print "not measured" once per cell with a
 * footnote marker, and the distinct reasons once, below the table.
 */

const SPLIT = /^(not measured|not run)\s+—\s+([\s\S]+)$/;
const MAX_REASON = 160;

/**
 * A tool's failure reason is sometimes its raw log (progress lines, runner paths,
 * temp directories). That is not copy for a public page: name the cause when it
 * is recognisable, otherwise show the first line with paths removed, cut short.
 */
function summariseReason(reason) {
  const r = String(reason);
  if (/out ?of ?memory|Java heap/i.test(r)) return 'the analysis ran out of memory on the CI runner';
  if (/no space left on device/i.test(r)) return 'the CI runner ran out of disk space';
  const first = r.split('\n')[0]
    .replace(/(?:[A-Za-z]:)?(?:\/[\w.@-]+){2,}\/?/g, '…')
    .replace(/\s+/g, ' ')
    .trim();
  return first.length > MAX_REASON ? `${first.slice(0, MAX_REASON - 1).trimEnd()}…` : first;
}

/**
 * @param {{ text: string, kind: string }} cell
 * @returns {{ text: string, reason: string|null }}
 */
function compactCell(cell) {
  const m = cell && typeof cell.text === 'string' ? SPLIT.exec(cell.text) : null;
  if (!m) return { text: cell && typeof cell.text === 'string' ? cell.text : 'not measured', reason: null };
  return { text: m[1], reason: summariseReason(m[2]) };
}

/** Distinct reasons in first-seen order, and each reason's 1-based footnote number. */
function footnotes(rows) {
  const order = [];
  for (const r of rows) for (const c of r.cells) {
    const { reason } = compactCell(c);
    if (reason && !order.includes(reason)) order.push(reason);
  }
  return { notes: order, numberOf: (reason) => order.indexOf(reason) + 1 };
}

module.exports = { compactCell, footnotes, summariseReason };
