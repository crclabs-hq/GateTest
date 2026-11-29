'use strict';
/**
 * The ONE wording of the report-first verdict (ADR-034 section 4; Doctrine 1 and 6): every surface that
 * says what blocks imports these. Pure, no I/O: the website's client-reachable files (gate-verdict.js) may
 * import it, which they may not do with rule-standing.js (it reads the ledger from disk). rule-standing.js
 * re-exports all three.
 */

/** The ONE wording of the report-first headline lines (ADR-034 section 4; Doctrine 1 and 6). */
function blockingLine(proven) {
  if (proven === null || proven === undefined) return 'Blocking: only rules with proven precision block, and live-format credentials always block. The rule-standing ledger was not checked, so no rule was found proven; everything else is reported.';
  return `Blocking: only rules with proven precision block, and live-format credentials always block. ${proven} rule${proven === 1 ? ' is' : 's are'} proven today; everything else is reported.`;
}

/** Why a secrets finding blocks although its rule is not proven (the finding's own label). */
const ALWAYS_ENFORCED_LABEL = 'blocks under report-first: a live-format credential always blocks';

/** How many error findings report-first reported without blocking, for a summary (0 outside the mode). */
function reportFirstReported(summary) {
  const st = summary && summary.standing;
  return st && st.mode === 'report-first' && st.reportedNotBlocking > 0 ? st.reportedNotBlocking : 0;
}

/** "Passed (report-first): K findings reported, none from a proven rule". */
function passedLine(k) {
  return `Passed (report-first): ${k} finding${k === 1 ? '' : 's'} reported, none from a proven rule`;
}

module.exports = { blockingLine, passedLine, reportFirstReported, ALWAYS_ENFORCED_LABEL };
