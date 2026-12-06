'use strict';
/**
 * Acted-on rate per rule & per-repo dismissal muting (GT-F.128, research B2).
 * Single source of truth: strictly validated classRuleId + non-negative ints (zero PII),
 * actedOnRate = fixed / (fixed + dismissed) (null / NOT CHECKED when 0), and per-repo
 * dismissal mutes disclosed explicitly in notChecked — never a silent pass.
 */

const { ruleIdentity, classRuleId } = require('./rule-identity');

const DEFAULT_MUTE_THRESHOLD = 5;

const _nonNegInt = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0; };

function _classIdFromFinding(item) {
  if (typeof item === 'string') return classRuleId(item);
  if (!item || typeof item !== 'object') return null;
  return classRuleId(typeof item.id === 'string' && !item.name ? item.id : ruleIdentity(item));
}

function _addOutcome(byRule, rawId, fixed, dismissed) {
  const id = classRuleId(rawId);
  const f = _nonNegInt(fixed);
  const d = _nonNegInt(dismissed);
  if (!id || f + d === 0) return;
  const cur = byRule.get(id) || { id, fixed: 0, dismissed: 0 };
  cur.fixed += f;
  cur.dismissed += d;
  byRule.set(id, cur);
}

const _sortedOutcomes = (byRule) => [...byRule.values()]
  .filter((e) => e.fixed + e.dismissed > 0)
  .sort((a, b) => (a.id < b.id ? -1 : 1));

/**
 * Count findings fixed or dismissed per rule CLASS id (zero PII).
 * Accepts either a single counter map/array or `(previousFindings, currentFindings, dismissedRules)`.
 */
function buildActedOnByRule(previousFindings, currentFindings, dismissedRules) {
  const byRule = new Map();
  if (currentFindings === undefined && dismissedRules === undefined) {
    if (Array.isArray(previousFindings)) {
      for (const r of previousFindings) if (r && typeof r === 'object') _addOutcome(byRule, r.id || r.ruleId, r.fixed, r.dismissed);
    } else if (previousFindings && typeof previousFindings === 'object') {
      for (const [k, v] of Object.entries(previousFindings)) if (v && typeof v === 'object') _addOutcome(byRule, k, v.fixed, v.dismissed);
    }
    return _sortedOutcomes(byRule);
  }

  const countFindings = (arr, skipSuppressed) => {
    const counts = new Map();
    for (const f of Array.isArray(arr) ? arr : []) {
      if (f && typeof f === 'object' && (f.passed || (skipSuppressed && f.suppressed))) continue;
      const id = _classIdFromFinding(f);
      if (id) counts.set(id, (counts.get(id) || 0) + 1);
    }
    return counts;
  };
  const prevCounts = countFindings(previousFindings, false);
  const currCounts = countFindings(currentFindings, true);
  const dismissedCounts = new Map();
  if (dismissedRules instanceof Set || Array.isArray(dismissedRules)) {
    for (const item of dismissedRules) {
      const id = _classIdFromFinding(item);
      if (id) dismissedCounts.set(id, (dismissedCounts.get(id) || 0) + 1);
    }
  } else if (dismissedRules && typeof dismissedRules === 'object') {
    for (const [k, v] of Object.entries(dismissedRules)) {
      const id = classRuleId(k);
      const n = _nonNegInt(v);
      if (id && n > 0) dismissedCounts.set(id, (dismissedCounts.get(id) || 0) + n);
    }
  }

  for (const id of new Set([...prevCounts.keys(), ...dismissedCounts.keys()])) {
    const resolved = Math.max(0, (prevCounts.get(id) || 0) - (currCounts.get(id) || 0));
    const dismissed = dismissedCounts.get(id) || 0;
    _addOutcome(byRule, id, Math.max(0, resolved - dismissed), dismissed);
  }
  return _sortedOutcomes(byRule);
}

/** Compute acted-on rate: fixed / (fixed + dismissed) to 4 decimals, or null / NOT CHECKED when 0. */
function computeActedOnRate({ fixed = 0, dismissed = 0 } = {}) {
  const f = _nonNegInt(fixed);
  const d = _nonNegInt(dismissed);
  const totalActed = f + d;
  if (totalActed === 0) return { fixed: 0, dismissed: 0, totalActed: 0, actedOnRate: null, status: 'NOT CHECKED' };
  return { fixed: f, dismissed: d, totalActed, actedOnRate: Number((f / totalActed).toFixed(4)), status: 'CHECKED' };
}

/** Evaluate per-repo rule dismissal counts against threshold; every muted rule gets a NOT CHECKED entry. */
function evaluateRepoRuleMutes(dismissalsByRule, { threshold = DEFAULT_MUTE_THRESHOLD } = {}) {
  const minDismissals = Number.isInteger(threshold) && threshold >= 1 ? threshold : DEFAULT_MUTE_THRESHOLD;
  const entries = dismissalsByRule instanceof Map
    ? [...dismissalsByRule.entries()]
    : Object.entries(dismissalsByRule && typeof dismissalsByRule === 'object' ? dismissalsByRule : {});
  const notCheckedEntries = [];
  for (const [ruleId, rawCount] of entries) {
    const id = typeof ruleId === 'string' ? ruleId.trim() : '';
    const dismissals = _nonNegInt(rawCount);
    if (!id || dismissals < minDismissals) continue;
    notCheckedEntries.push({ ruleId: id, status: 'NOT CHECKED', reason: `muted after ${dismissals} maintainer dismissals on this repo`, dismissals });
  }
  notCheckedEntries.sort((a, b) => (a.ruleId < b.ruleId ? -1 : 1));
  const mutedRules = notCheckedEntries.map((e) => e.ruleId);
  return { mutedRules, mutedSet: new Set(mutedRules), notCheckedEntries, threshold: minDismissals };
}

function _normalizeMuteInput(mutedInput) {
  if (!mutedInput) return { mutedSet: new Set(), entryByRule: new Map() };
  if (Array.isArray(mutedInput.notCheckedEntries)) {
    const entryByRule = new Map(mutedInput.notCheckedEntries.map((e) => [e.ruleId, e]));
    return { mutedSet: new Set(entryByRule.keys()), entryByRule };
  }
  const ids = mutedInput instanceof Set ? [...mutedInput] : Array.isArray(mutedInput) ? mutedInput : [];
  const entryByRule = new Map();
  for (const raw of ids) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const ruleId = raw.trim();
    entryByRule.set(ruleId, { ruleId, status: 'NOT CHECKED', reason: 'muted after repeated maintainer dismissals on this repo', dismissals: null });
  }
  return { mutedSet: new Set(entryByRule.keys()), entryByRule };
}

/** Filter muted rules out of active findings and disclose every muted rule explicitly in notChecked. */
function applyRepoRuleMutes(results, mutedRules) {
  const { mutedSet, entryByRule } = _normalizeMuteInput(mutedRules);
  const list = Array.isArray(results) ? results : [];
  if (mutedSet.size === 0) return { results: list, mutedCount: 0, notChecked: [] };

  let mutedCount = 0;
  const filtered = list.map((r) => {
    if (!r || !Array.isArray(r.checks)) return r;
    const kept = [];
    const resultNotChecked = Array.isArray(r.notChecked) ? [...r.notChecked] : [];
    const seen = new Set(resultNotChecked.map((e) => e && e.ruleId));
    let resultMuted = 0;
    let mutedErrors = 0;
    let mutedWarnings = 0;
    for (const c of r.checks) {
      if (!c || c.passed) { kept.push(c); continue; }
      const fullId = ruleIdentity(c);
      const clsId = classRuleId(fullId);
      const matched = mutedSet.has(fullId) ? fullId : (clsId && mutedSet.has(clsId) ? clsId : null);
      if (!matched) { kept.push(c); continue; }
      resultMuted++;
      mutedCount++;
      if (c.severity === 'warning') mutedWarnings++;
      else if (c.severity !== 'info') mutedErrors++;
      if (!seen.has(matched)) { seen.add(matched); resultNotChecked.push(entryByRule.get(matched)); }
    }
    if (resultMuted === 0) return r;
    return {
      ...r,
      checks: kept,
      ...(typeof r.errors === 'number' ? { errors: Math.max(0, r.errors - mutedErrors) } : {}),
      ...(typeof r.warnings === 'number' ? { warnings: Math.max(0, r.warnings - mutedWarnings) } : {}),
      notChecked: resultNotChecked,
    };
  });

  const notChecked = [...entryByRule.values()].sort((a, b) => (a.ruleId < b.ruleId ? -1 : 1));
  return { results: filtered, mutedCount, notChecked };
}

module.exports = { DEFAULT_MUTE_THRESHOLD, buildActedOnByRule, computeActedOnRate, evaluateRepoRuleMutes, applyRepoRuleMutes };
