'use strict';

/**
 * Compact rendering of head-to-head cells. A tool that was not measured or not
 * run carries a full reason sentence in its cell; repeated in sixteen rows it
 * crushed the table to ~90px columns. Print "not measured" once per cell with a
 * footnote marker, and the distinct reasons once, below the table.
 */

const SPLIT = /^(not measured|not run)\s+—\s+(.+)$/;

/**
 * @param {{ text: string, kind: string }} cell
 * @returns {{ text: string, reason: string|null }}
 */
function compactCell(cell) {
  const m = cell && typeof cell.text === 'string' ? SPLIT.exec(cell.text) : null;
  if (!m) return { text: cell && typeof cell.text === 'string' ? cell.text : 'not measured', reason: null };
  return { text: m[1], reason: m[2] };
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

module.exports = { compactCell, footnotes };
