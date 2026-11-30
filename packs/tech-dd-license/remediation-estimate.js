'use strict';

/**
 * Remediation effort ESTIMATE for due-diligence findings.
 *
 * A fixed, documented table: engineer-hours per finding, by class. It is a planning aid for a buyer's
 * budget conversation, not a quote and not a measurement; every output says so. Findings the scan
 * could not check are not estimated (their cost is unknown, and the output says that too).
 */

const TABLE_VERSION = 'dd-remediation-hours/1';

// Hours are for one finding, one engineer, including a regression test and review. Rationale per row.
const HOURS_BY_CLASS = Object.freeze({
  'transitive-strong-copyleft': { hours: 16, why: 'replace or isolate a copyleft dependency along its path, retest' },
  'incompatible-spdx-license': { hours: 4, why: 'review linking and notice obligations, document or swap' },
  'source-available-license': { hours: 8, why: 'legal review and a licensed alternative or purchase' },
  'missing-package-license': { hours: 1, why: 'confirm upstream terms and record the licence' },
  'reachable-advisory-cve': { hours: 3, why: 'upgrade to a patched release and re-verify reachability' },
  'critical-ast-deal-blocker': { hours: 4, why: 'fix the flagged flow (escape, parameterise, authorise) and add a test' },
});
const DEFAULT_CLASS = Object.freeze({ hours: 2, why: 'class not in the table: flat allowance' });

/** @param {{ruleId?:string}[]} findings @returns {object} */
function estimateRemediation(findings) {
  const byClass = new Map();
  for (const f of Array.isArray(findings) ? findings : []) {
    const id = f && typeof f.ruleId === 'string' ? f.ruleId : 'unclassified';
    byClass.set(id, (byClass.get(id) || 0) + 1);
  }
  const rows = [...byClass.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([cls, count]) => {
    const row = HOURS_BY_CLASS[cls] || DEFAULT_CLASS;
    return { class: cls, count, hoursEach: row.hours, hours: row.hours * count, basis: row.why };
  });
  return {
    estimate: true,
    tableVersion: TABLE_VERSION,
    unit: 'engineer-hours',
    totalHours: rows.reduce((n, r) => n + r.hours, 0),
    byClass: rows,
    caveat: 'ESTIMATE from a fixed per-class table, not a quote. Excludes anything listed as not checked, whose cost is unknown.',
  };
}

function renderEstimateMarkdown(est) {
  const lines = ['', '## Remediation effort (ESTIMATE)', '', est.caveat, '', `Total: **${est.totalHours} engineer-hours** (table ${est.tableVersion})`, ''];
  if (est.byClass.length > 0) {
    lines.push('| Finding class | Count | Hours each | Hours |', '| --- | ---: | ---: | ---: |');
    for (const r of est.byClass) lines.push(`| \`${r.class}\` | ${r.count} | ${r.hoursEach} | ${r.hours} |`);
  }
  return `${lines.join('\n')}\n`;
}

module.exports = { estimateRemediation, renderEstimateMarkdown, HOURS_BY_CLASS, TABLE_VERSION };
