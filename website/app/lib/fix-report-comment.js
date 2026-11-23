'use strict';

const { customerReason } = require('./not-checked-copy');

/**
 * The ONE comment /api/scan/fix leaves on the fix PR it opened.
 *
 * Why (move 7 audit, 2026-10-15): the route posted up to four separate
 * comments — verification, architecture notes, pair review, confidence —
 * each a fresh POST that nothing ever updated (route.ts, four
 * `postPrComment` calls). Now every section is collected, then written ONCE
 * through the shared find-and-update (lib/pr-comment.js, FIX_REPORT_MARKER),
 * so a re-run updates the same comment and a host without comment edits
 * still gets exactly one.
 *
 * Three states per section, printed, never implied (Doctrine #1, #6):
 *   ok          — the section's own markdown
 *   failed      — what was attempted and why it did not produce a report
 *   not-checked — why it did not run (not in this tier, input missing)
 *
 * Pure, no I/O — tests/pr-comment.test.js renders it directly.
 */

const { FIX_REPORT_MARKER, STATE_MARKS } = require('../../../lib/pr-comment');

/** @typedef {{ state: 'ok', markdown: string } | { state: 'failed', reason: string } | { state: 'not-checked', reason: string }} Section */

const SECTION_TITLES = Object.freeze({
  verification: 'Verification',
  architecture: 'Architecture notes',
  pairReview: 'Pair review',
  confidence: 'Confidence',
});

const SECTION_ORDER = Object.freeze(['verification', 'architecture', 'pairReview', 'confidence']);

/**
 * The verification section from the per-file re-scan.
 * @param {number} issuesFixed
 * @param {string[]} remaining  "**file**: issue, issue" lines for files still flagged
 * @returns {Section}
 */
function verificationSection(issuesFixed, remaining) {
  if (!Array.isArray(remaining) || remaining.length === 0) {
    return {
      state: 'ok',
      markdown: `${STATE_MARKS.passed} **Passed** — all ${issuesFixed} fixes were re-scanned with GateTest's pattern scanner. No new issues introduced.`,
    };
  }
  return {
    state: 'ok',
    markdown: [
      `${STATE_MARKS.advisory} **${remaining.length} file${remaining.length === 1 ? '' : 's'} may still have issues** — review ${remaining.length === 1 ? 'it' : 'them'} before merging:`,
      ...remaining.map((r) => `- ${r}`),
    ].join('\n'),
  };
}

/** @param {Section|undefined} section */
function renderSection(section) {
  if (!section) return `${STATE_MARKS.cannotTell} Not checked — this run produced no result for it.`;
  if (section.state === 'ok') return String(section.markdown || '').trim() || `${STATE_MARKS.cannotTell} Not checked — the section came back empty.`;
  if (section.state === 'failed') return `${STATE_MARKS.failed} **Failed** — ${customerReason(section.reason, undefined, 'failed')}`;
  return `${STATE_MARKS.cannotTell} Not checked — ${customerReason(section.reason)}`;
}

/**
 * @param {{ verification?: Section, architecture?: Section, pairReview?: Section, confidence?: Section }} sections
 * @returns {string}
 */
function renderFixReport(sections) {
  const lines = [FIX_REPORT_MARKER, '## GateTest fix report', ''];
  for (const key of SECTION_ORDER) {
    lines.push(`### ${SECTION_TITLES[key]}`, '', renderSection(sections && sections[key]), '');
  }
  return lines.join('\n').trimEnd() + '\n';
}

module.exports = { renderFixReport, verificationSection, SECTION_ORDER };
