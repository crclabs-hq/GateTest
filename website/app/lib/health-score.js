'use strict';

/** Health-score aggregator: converts clustered findings into a deterministic 0-100 score, letter grade, and completeness state. */

const { UNREACHABLE, contentNotChecked } = require('../../../src/core/page-content-assess');

const HIGH_SIGNAL_WEIGHTS = Object.freeze({ error: 12, warning: 5, info: 0 });
const STANDARD_WEIGHTS = Object.freeze({ error: 6, warning: 2, info: 0 });
const INSTANCE_MULTIPLIER_CAP = 1.8;
const CONTENT_UNINSPECTED_CEILING = 89;
const LIVE_URL_MODULES = Object.freeze(['webHeaders', 'seo', 'accessibility', 'cookieSecurity', 'links']);
const FAILED_ON_FINDINGS = /^\d+ error\(s\): /;

function instanceMultiplier(count) {
  const n = typeof count === 'number' && Number.isFinite(count) ? Math.max(1, count) : 1;
  return Math.min(INSTANCE_MULTIPLIER_CAP, 1 + Math.log10(n) * 0.4);
}

/**
 * @param {Array<{severity:string, isHighSignal:boolean, count:number}>} clusters
 * @param {{totalModules:number, checkedModules:number, notChecked:Array<{module:string, reason:string}>}} [moduleCoverage]
 * @param {{inspected?:boolean, kind?:string|null, reason?:string|null}|null} [contentCoverage]
 * @returns {{score:number|null, grade:'A'|'B'|'C'|'D'|'F'|null, deductions:Array<{ruleKey?:string, severity:string, deduction:number, instances:number, highSignal:boolean}>, summary:string, completeness:{state:'complete'|'partial'|'none'|'unknown', notCheckedCount:number, checkedCount:number, totalCount:number, label:string|null}, coverage?:{totalModules:number, checkedModules:number, notCheckedModules:string[], notChecked:Array<{module:string, reason:string}>}}}
 */
function computeHealthScore(clusters, moduleCoverage, contentCoverage) {
  const safe = Array.isArray(clusters) ? clusters : [];
  const deductions = [];
  let score = 100;

  for (const c of safe) {
    if (!c || typeof c !== 'object') continue;
    const severity = c.severity || 'warning';
    const base = (c.isHighSignal ? HIGH_SIGNAL_WEIGHTS : STANDARD_WEIGHTS)[severity] || 0;
    if (base === 0) continue;
    const ded = Math.round(base * instanceMultiplier(c.count || 1) * 10) / 10;
    score -= ded;
    deductions.push({
      ruleKey: c.ruleKey || c.title || '(unknown)',
      severity,
      deduction: ded,
      instances: c.count || 1,
      highSignal: Boolean(c.isHighSignal),
    });
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const contentUninspected = Boolean(contentCoverage) && contentCoverage.inspected === false;
  if (contentUninspected) score = Math.min(score, CONTENT_UNINSPECTED_CEILING);
  let grade = scoreToGrade(score);
  let summary = renderSummary(score, grade, deductions, safe.length, moduleCoverage);
  const completeness = completenessOf(moduleCoverage, contentCoverage);
  if (completeness.state === 'none') {
    score = null;
    grade = null;
    summary = contentUninspected ? `No score: ${contentCoverage.reason}.` : 'Not checked: no check produced a result, so there is no score.';
  } else if (contentUninspected) {
    summary = `Page content NOT inspected (${contentCoverage.reason || 'loaded by JavaScript'}); score capped at ${CONTENT_UNINSPECTED_CEILING}. ${summary}`;
  }

  const result = { score, grade, deductions, summary, completeness };
  if (contentUninspected) result.contentCoverage = contentCoverage;
  if (moduleCoverage && Array.isArray(moduleCoverage.notChecked) && moduleCoverage.notChecked.length > 0) {
    result.coverage = {
      totalModules: moduleCoverage.totalModules,
      checkedModules: moduleCoverage.checkedModules,
      notCheckedModules: moduleCoverage.notChecked.map((n) => n.module),
      notChecked: moduleCoverage.notChecked,
    };
  }
  return result;
}

/**
 * Canonical completeness state of a graded result (`complete` | `partial` | `none` | `unknown`).
 * @param {{totalModules:number, checkedModules:number, notChecked?:Array}|null|undefined} moduleCoverage
 * @param {{inspected?:boolean, kind?:string|null, reason?:string|null}|null} [contentCoverage]
 * @returns {{state:'complete'|'partial'|'none'|'unknown', notCheckedCount:number, checkedCount:number, totalCount:number, label:string|null}}
 */
function completenessOf(moduleCoverage, contentCoverage) {
  const cov = moduleCoverage;
  if (!cov || typeof cov !== 'object' || !Number.isFinite(cov.totalModules)) {
    return { state: 'unknown', notCheckedCount: 0, checkedCount: 0, totalCount: 0, label: null };
  }
  const unread = contentNotChecked(contentCoverage).length;
  const total = Math.max(0, Math.round(cov.totalModules)) + unread;
  const notCheckedCount = (Array.isArray(cov.notChecked) ? cov.notChecked.length : 0) + unread;
  const checkedCount = Math.min(Math.max(0, total - notCheckedCount), Number.isFinite(cov.checkedModules) ? Math.max(0, Math.round(cov.checkedModules)) : total);
  if (checkedCount === 0 || (unread && contentCoverage.kind === UNREACHABLE)) {
    return { state: 'none', notCheckedCount, checkedCount, totalCount: total, label: 'Not checked' };
  }
  if (notCheckedCount > 0) {
    return { state: 'partial', notCheckedCount, checkedCount, totalCount: total, label: `${notCheckedCount} not checked` };
  }
  return { state: 'complete', notCheckedCount: 0, checkedCount, totalCount: total, label: null };
}

/**
 * Customer wording for a graded result with unchecked modules.
 * @param {string|null|undefined} grade
 * @param {number} notCheckedCount
 * @returns {string}
 */
function partialPhrase(grade, notCheckedCount) {
  return `${grade === 'D' || grade === 'F' ? '' : 'Passed, '}${notCheckedCount} not checked`;
}

/**
 * Derive card completeness from server `completeness` or legacy `notCheckedModules` fields.
 * @param {{completeness?:{state:string, notCheckedCount:number, checkedCount:number, totalCount:number, label:string|null}, notCheckedModules?:string[], totalModules?:number}} r
 * @returns {{state:'complete'|'partial'|'none'|'unknown', notCheckedCount:number, checkedCount:number, totalCount:number, label:string|null}}
 */
function completenessForCard(r) {
  const c = r && r.completeness;
  if (c && typeof c === 'object' && ['complete', 'partial', 'none', 'unknown'].includes(c.state) && Number.isFinite(c.notCheckedCount)) {
    return /** @type {any} */ (c);
  }
  const names = Array.from(new Set(Array.isArray(r && r.notCheckedModules) ? r.notCheckedModules : []));
  if (names.length === 0) return completenessOf(null);
  const total = r && Number.isFinite(r.totalModules) && r.totalModules > 0 ? Math.round(r.totalModules) : null;
  const moduleNames = names.filter((n) => n !== 'page-content');
  if (total !== null && moduleNames.length >= total) {
    return { state: 'none', notCheckedCount: names.length, checkedCount: 0, totalCount: total, label: 'Not checked' };
  }
  return {
    state: 'partial',
    notCheckedCount: names.length,
    checkedCount: total === null ? 0 : Math.max(0, total - moduleNames.length),
    totalCount: total === null ? 0 : total,
    label: `${names.length} not checked`,
  };
}

function failedToRun(r) {
  return r.status === 'failed' && Boolean(r.error) && r.failedOnFindings !== true && !FAILED_ON_FINDINGS.test(String(r.error));
}

/**
 * Partition per-module results into checked vs. notChecked (excluding not_applicable).
 * @param {Array<{module?:string, name?:string, checks?:Array<{notChecked?:boolean, message?:string}>}>} results
 * @returns {{totalModules:number, checkedModules:number, notChecked:Array<{module:string, reason:string}>}}
 */
function deriveModuleCoverage(results) {
  const safe = (Array.isArray(results) ? results : []).filter((r) => r && r.skipKind !== 'not_applicable');
  const notChecked = [];
  for (const r of safe) {
    const mod = r.module || r.name || '(unknown)';
    if (r.crashed === true || failedToRun(r)) {
      notChecked.push({ module: mod, reason: 'crashed: ' + String(r.error || 'did not complete').slice(0, 200), kind: 'failed' });
      continue;
    }
    const nc = (Array.isArray(r.checks) ? r.checks : []).find((c) => c && c.notChecked === true)
      || (r.status === 'skipped' || r.skipKind ? { message: r.error, reasonKind: r.reasonKind } : null);
    if (nc) {
      const kind = nc.reasonKind || r.reasonKind;
      notChecked.push({ module: mod, reason: nc.message || 'not checked', ...(kind ? { kind } : {}) });
    }
  }
  return { totalModules: safe.length, checkedModules: Math.max(0, safe.length - notChecked.length), notChecked };
}

/**
 * Free-safe check-name breakdown (names + pass/fail only, no paid fix guidance) for live-URL modules.
 * @param {Array<{module?:string, name?:string, duration?:number, checks?:Array<{name:string, passed:boolean, severity?:string, notChecked?:boolean, message?:string}>}>} results
 * @param {string[]} [liveModules]
 * @returns {Array<{module:string, status:'checked'|'not-checked', reason?:string, duration?:number, checks:Array<{name:string, passed:boolean, severity:string}>}>}
 */
function deriveFreeCheckNames(results, liveModules) {
  const safe = Array.isArray(results) ? results : [];
  const live = new Set(Array.isArray(liveModules) && liveModules.length > 0 ? liveModules : LIVE_URL_MODULES);
  const out = [];
  for (const r of safe) {
    if (!r) continue;
    const moduleName = r.module || r.name;
    if (!moduleName || !live.has(moduleName)) continue;
    const checks = Array.isArray(r.checks) ? r.checks : [];
    const notCheckedCheck = checks.find((c) => c && c.notChecked === true);
    if (notCheckedCheck) {
      out.push({
        module: moduleName,
        status: 'not-checked',
        reason: notCheckedCheck.message || 'not checked',
        ...(notCheckedCheck.reasonKind ? { kind: notCheckedCheck.reasonKind } : {}),
        duration: r.duration,
        checks: [],
      });
      continue;
    }
    const safeChecks = checks
      .filter((c) => c && c.name && !c.notChecked)
      .map((c) => ({ name: c.name, passed: Boolean(c.passed), severity: c.severity || (c.passed ? 'info' : 'error') }));
    out.push({ module: moduleName, status: 'checked', duration: r.duration, checks: safeChecks });
  }
  return out;
}

/**
 * Explain score movement caused by coverage or engine build changes between two scans of the same URL.
 * @param {{totalModules?:number, checkedModules?:number, notCheckedModules?:string[], score?:number, build?:string}|null|undefined} previous
 * @param {{totalModules?:number, checkedModules?:number, notCheckedModules?:string[], score?:number, build?:string}} current
 * @returns {string|null}
 */
function explainScoreChange(previous, current) {
  if (!previous || !current) return null;
  if (typeof previous.checkedModules !== 'number' || typeof current.checkedModules !== 'number') return null;
  const prevNotChecked = Array.isArray(previous.notCheckedModules) ? previous.notCheckedModules.length : 0;
  const curNotChecked = Array.isArray(current.notCheckedModules) ? current.notCheckedModules.length : 0;

  let coverageLine = null;
  if (curNotChecked > prevNotChecked) {
    coverageLine = `${curNotChecked} of ${current.totalModules} modules were excluded as not-checked this scan (previously ${prevNotChecked}) — the score is computed over fewer modules than your last scan of this URL.`;
  } else if (current.checkedModules > previous.checkedModules) {
    const added = current.checkedModules - previous.checkedModules;
    coverageLine = `${added} check${added === 1 ? '' : 's'} ${added === 1 ? 'was' : 'were'} added since your last scan of this URL (${previous.checkedModules} → ${current.checkedModules} of ${current.totalModules} modules now run real checks) — part of any score change reflects new coverage, not a change on your site.`;
  }

  let buildLine = null;
  if (
    typeof previous.build === 'string' && previous.build.length > 0 &&
    typeof current.build === 'string' && current.build.length > 0 &&
    previous.build !== current.build &&
    typeof previous.score === 'number' && typeof current.score === 'number' &&
    previous.score !== current.score
  ) {
    buildLine = `GateTest was updated between your scans (build ${previous.build.slice(0, 8)} → ${current.build.slice(0, 8)}). Rule changes in that update can move the score without any change on your site.`;
  }

  return coverageLine && buildLine ? `${coverageLine} ${buildLine}` : (coverageLine || buildLine);
}

function renderCoverageLine(moduleCoverage) {
  if (!moduleCoverage || !Array.isArray(moduleCoverage.notChecked) || moduleCoverage.notChecked.length === 0) return null;
  return `${moduleCoverage.notChecked.length} of ${moduleCoverage.totalModules} modules not checked: ${moduleCoverage.notChecked.map((n) => n.module).join(', ')}`;
}

/** @param {number} score */
function scoreToGrade(score) {
  if (score >= 90) return 'A';
  if (score >= 75) return 'B';
  if (score >= 60) return 'C';
  if (score >= 40) return 'D';
  return 'F';
}

function renderSummary(score, grade, deductions, clusterCount, moduleCoverage) {
  const coverageLine = renderCoverageLine(moduleCoverage);
  const coverageSuffix = coverageLine
    ? ` Score computed over ${moduleCoverage.checkedModules} of ${moduleCoverage.totalModules} modules — ${coverageLine}.`
    : '';
  if (clusterCount === 0) {
    return `Health Score: ${score}/100 (${grade}) — no findings to deduct from.${coverageSuffix}`;
  }
  const errorCount = deductions.filter((d) => d.severity === 'error').length;
  const warningCount = deductions.filter((d) => d.severity === 'warning').length;
  const highSignalCount = deductions.filter((d) => d.highSignal).length;
  const parts = [
    `Health Score: ${score}/100 (${grade}).`,
    `${clusterCount} root-cause cluster${clusterCount === 1 ? '' : 's'}.`,
  ];
  if (errorCount > 0) parts.push(`${errorCount} error-severity.`);
  if (warningCount > 0) parts.push(`${warningCount} warning-severity.`);
  if (highSignalCount > 0) parts.push(`${highSignalCount} high-signal (urgent).`);
  if (coverageSuffix) parts.push(coverageSuffix.trim());
  return parts.join(' ');
}

function renderHealthScoreCard(result) {
  if (!result || typeof result.score !== 'number') return '';
  const partial = result.completeness && result.completeness.state === 'partial';
  const sevEmoji = partial ? '🟡' : result.score >= 90 ? '✅' : result.score >= 75 ? '🟢' : result.score >= 60 ? '🟡' : result.score >= 40 ? '🟠' : '🔴';
  const lines = [
    `## ${sevEmoji} Health Score: ${result.score} / 100 — Grade ${result.grade}${partial ? ` (${result.completeness.label})` : ''}`,
    '',
    result.summary,
  ];
  if (Array.isArray(result.deductions) && result.deductions.length > 0) {
    lines.push('', '| # | Rule | Severity | Instances | Points lost |', '| --- | --- | --- | --- | --- |');
    const sorted = [...result.deductions].sort((a, b) => b.deduction - a.deduction).slice(0, 20);
    sorted.forEach((d, i) => {
      lines.push(`| ${i + 1} | ${d.highSignal ? '🔥' : ''} \`${d.ruleKey}\` | ${d.severity} | ${d.instances} | -${d.deduction} |`);
    });
    if (result.deductions.length > 20) {
      lines.push('', `_+ ${result.deductions.length - 20} more deductions not shown._`);
    }
  }
  return lines.join('\n');
}

module.exports = {
  CONTENT_UNINSPECTED_CEILING,
  HIGH_SIGNAL_WEIGHTS,
  STANDARD_WEIGHTS,
  INSTANCE_MULTIPLIER_CAP,
  instanceMultiplier,
  scoreToGrade,
  computeHealthScore,
  completenessOf,
  contentNotChecked,
  completenessForCard,
  partialPhrase,
  renderHealthScoreCard,
  deriveModuleCoverage,
  failedToRun,
  renderCoverageLine,
  explainScoreChange,
  LIVE_URL_MODULES,
  deriveFreeCheckNames,
};
