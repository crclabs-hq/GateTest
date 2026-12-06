'use strict';

/**
 * One canonical PR comment budget policy shared across every PR surface
 * (App, Action, and bridge renderers) — GT-F.129 (Doctrine 4).
 *
 * Contract: one sticky comment updated in place, silent when clean, new
 * findings only when diff-attributed (`inDiff`), hard item cap (default 15,
 * ceiling 20) with omitted count, zero style nits, PR description never edited.
 */

const DEFAULT_MAX_COMMENT_ITEMS = 15;
const MAX_COMMENT_ITEMS_CEILING = 20;

const SEVERITY_RANK = Object.freeze({
  blocker: 5, critical: 5, error: 4, high: 4, major: 3, warning: 3, medium: 3, minor: 2, low: 2, info: 1, note: 1, style: 1,
});
const ACTIONABLE_SEVERITIES = new Set([
  'blocker', 'critical', 'error', 'high', 'major', 'warning', 'medium', 'minor', 'low',
]);
const STYLE_NIT_SEVERITIES = new Set(['info', 'note', 'style']);
const STYLE_NIT_CATEGORIES = new Set(['style', 'nit', 'formatting']);

/** Clamp a requested item cap into [1, MAX_COMMENT_ITEMS_CEILING]. */
function resolveCommentCap(limit) {
  if (limit === undefined || limit === null) return DEFAULT_MAX_COMMENT_ITEMS;
  const n = Number(limit);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_MAX_COMMENT_ITEMS;
  return Math.min(Math.floor(n), MAX_COMMENT_ITEMS_CEILING);
}

/** True for `info`-severity or pure style/formatting nits that never block. */
function isStyleNit(finding) {
  if (!finding || typeof finding !== 'object' || finding.blocking === true) return false;
  const sev = String(finding.severity || '').toLowerCase().trim();
  if (STYLE_NIT_SEVERITIES.has(sev) || finding.styleNit === true) return true;
  const cat = String(finding.category || finding.kind || '').toLowerCase().trim();
  return STYLE_NIT_CATEGORIES.has(cat) && sev !== 'error' && sev !== 'critical' && sev !== 'blocker';
}

/** True when a finding is eligible to appear in a PR comment. */
function isActionableFinding(finding) {
  if (!finding || typeof finding !== 'object') return false;
  if (finding.duplicateOf || finding.passed === true || finding.suppressed === true) return false;
  if (isStyleNit(finding)) return false;
  if (finding.blocking === true) return true;
  return ACTIONABLE_SEVERITIES.has(String(finding.severity || '').toLowerCase().trim());
}

function severityRankOf(finding) {
  const sev = String((finding && finding.severity) || '').toLowerCase().trim();
  if (Object.prototype.hasOwnProperty.call(SEVERITY_RANK, sev)) return SEVERITY_RANK[sev];
  return finding && finding.blocking === true ? 4 : 2;
}

function compareFindings(a, b) {
  return (Number(b.blocking === true) - Number(a.blocking === true))
    || (severityRankOf(b) - severityRankOf(a))
    || String(a.file || a.path || '').localeCompare(String(b.file || b.path || ''))
    || ((Number(a.line || a.startLine || 0) || 0) - (Number(b.line || b.startLine || 0) || 0))
    || String(a.ruleId || a.rule || a.id || '').localeCompare(String(b.ruleId || b.rule || b.id || ''));
}

/** Human-readable omitted count line, or null when nothing was cut. */
function formatOmittedSummary(omittedCount, cap = DEFAULT_MAX_COMMENT_ITEMS) {
  if (!Number.isInteger(omittedCount) || omittedCount <= 0) return null;
  const effectiveCap = resolveCommentCap(cap);
  return `...and ${omittedCount} more finding${omittedCount === 1 ? '' : 's'} omitted (capped at ${effectiveCap})`;
}

/**
 * Filter style nits and pre-existing findings, rank deterministically
 * (blocking errors first, then warnings, then file/line), and cap to the budget.
 */
function applyCommentBudget(findings, opts = {}) {
  const raw = Array.isArray(findings) ? findings : [];
  const cap = resolveCommentCap(opts.limit);
  const newOnly = opts.newOnly !== false;
  const requireInDiff = opts.requireInDiff === true;
  const preserveOrder = opts.preserveOrder === true;

  let styleNitsFiltered = 0;
  let preExistingFiltered = 0;
  const actionable = [];

  for (const f of raw) {
    if (!f || typeof f !== 'object' || f.passed === true || f.suppressed === true || f.duplicateOf) continue;
    if (isStyleNit(f)) { styleNitsFiltered += 1; continue; }
    if (!isActionableFinding(f)) continue;
    if (newOnly && ((requireInDiff && f.inDiff !== true) || (typeof f.inDiff === 'boolean' && f.inDiff === false))) {
      preExistingFiltered += 1;
      continue;
    }
    actionable.push(f);
  }

  const ranked = preserveOrder ? actionable : actionable.slice().sort(compareFindings);
  const totalActionable = ranked.length;
  const listed = ranked.slice(0, cap);
  const omittedCount = Math.max(0, totalActionable - listed.length);

  return {
    listed,
    omittedCount,
    totalActionable,
    styleNitsFiltered,
    preExistingFiltered,
    cap,
    omittedSummary: formatOmittedSummary(omittedCount, cap),
  };
}

/** Decide whether a PR surface skips, updates a stale sticky comment, or upserts. */
function decideCommentAction({ actionableCount = 0, hasExistingStickyComment = false, forcePost = false } = {}) {
  const count = Number.isFinite(Number(actionableCount)) && Number(actionableCount) > 0
    ? Math.floor(Number(actionableCount)) : 0;
  if (count > 0 || forcePost === true) {
    return { action: 'upsert', createIfMissing: true, reason: 'post or update one sticky comment', editsPrDescription: false };
  }
  if (hasExistingStickyComment === true) {
    return { action: 'update_clean', createIfMissing: false, reason: 'update prior sticky comment to clean', editsPrDescription: false };
  }
  return { action: 'skip', createIfMissing: false, reason: 'clean PR — silent by default', editsPrDescription: false };
}

module.exports = {
  DEFAULT_MAX_COMMENT_ITEMS,
  MAX_COMMENT_ITEMS_CEILING,
  resolveCommentCap,
  isStyleNit,
  isActionableFinding,
  formatOmittedSummary,
  applyCommentBudget,
  decideCommentAction,
};
