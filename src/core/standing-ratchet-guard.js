'use strict';

/**
 * Nightly precision standing ratchet guard (ADR-015 §4 / GT-S.13).
 * Diffs rule-standing ledger snapshots, blocks unapproved promotions,
 * threshold loosenings, silent blocking regressions, and unreviewed mass
 * demotions, and formats an honest markdown PR summary.
 */

const { computeStanding, PROVEN_BOUND } = require('./rule-standing');

const DEFAULT_MIN_JUDGED = 59;
const DEFAULT_MAX_UNREVIEWED_DEMOTIONS = 5;
const THRESHOLD_KEYS = Object.freeze(['z', 'minJudged', 'provenBound', 'warningBound']);
const SYNTHETIC_RE = /\b(synthetic|answer[-_]?key|fixture|template|mock|planted)\b/i;

const STANDING_RANK = Object.freeze({
  unproven: 0, not_checked: 0, 'not-checked': 0,
  warning: 1, provisional: 1, advisory: 1,
  proven: 2, blocking: 2,
});

const isBlockingStanding = (s) => STANDING_RANK[s] === 2;
const hasText = (v) => typeof v === 'string' && v.trim().length > 0;
const formatBound = (b) => (Number.isFinite(b) ? b.toFixed(4) : 'n/a');

function sumJudgedSources(sources) {
  let tp = 0;
  let fp = 0;
  for (const j of sources) {
    tp += (Number(j.real) || 0) + (Number(j.acceptable) || 0);
    fp += (Number(j.falsePositive) || 0) + (Number(j.unsure) || 0);
  }
  return { tp, fp, n: tp + fp };
}

function validateLedger(ledger, label) {
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) {
    return { ok: false, reason: `${label} ledger is missing or not an object` };
  }
  if (!Array.isArray(ledger.rules)) {
    return { ok: false, reason: `${label} ledger is missing a valid rules array` };
  }
  const byId = new Map();
  for (const entry of ledger.rules) {
    if (!entry || typeof entry !== 'object' || !hasText(entry.ruleId)) {
      return { ok: false, reason: `${label} ledger contains a rule entry without a valid ruleId` };
    }
    if (!Object.prototype.hasOwnProperty.call(STANDING_RANK, entry.standing)) {
      return { ok: false, reason: `${label} ledger has unrecognized standing "${String(entry.standing)}" for ${entry.ruleId}` };
    }
    if (byId.has(entry.ruleId)) {
      return { ok: false, reason: `${label} ledger contains duplicate ruleId "${entry.ruleId}"` };
    }
    byId.set(entry.ruleId, entry);
  }
  return { ok: true, byId };
}

function extractMetrics(entry) {
  const hasCounts = Number.isFinite(entry.tp) && Number.isFinite(entry.fp) && entry.tp >= 0 && entry.fp >= 0;
  let tp = hasCounts ? entry.tp : null;
  let fp = hasCounts ? entry.fp : null;
  let n = hasCounts ? tp + fp : (Number.isFinite(entry.n) && entry.n >= 0 ? entry.n : 0);
  if (!hasCounts && Array.isArray(entry.judged) && entry.judged.length > 0) {
    ({ tp, fp, n } = sumJudgedSources(entry.judged));
  }
  const computed = (tp !== null && fp !== null && n > 0)
    ? computeStanding({ rule: entry.ruleId, tp, fp, controlPairs: 1 }).lowerBound
    : null;
  const declared = Number.isFinite(entry.lowerBound) ? entry.lowerBound : null;
  const lowerBound = (computed !== null && declared !== null) ? Math.min(computed, declared) : computed;
  return { n, tp: tp === null ? 0 : tp, fp: fp === null ? 0 : fp, lowerBound };
}

function diffStandingLedgers(beforeLedger, afterLedger) {
  const empty = { promoted: [], demoted: [], added: [], removed: [], unchanged: [] };
  const beforeCheck = validateLedger(beforeLedger, 'before');
  if (!beforeCheck.ok) return { status: 'NOT CHECKED', reason: beforeCheck.reason, ...empty };
  const afterCheck = validateLedger(afterLedger, 'after');
  if (!afterCheck.ok) return { status: 'NOT CHECKED', reason: afterCheck.reason, ...empty };

  const ids = [...new Set([...beforeCheck.byId.keys(), ...afterCheck.byId.keys()])].sort();
  const result = { status: 'PASSED', reason: null, promoted: [], demoted: [], added: [], removed: [], unchanged: [] };
  for (const ruleId of ids) {
    const prev = beforeCheck.byId.get(ruleId);
    const next = afterCheck.byId.get(ruleId);
    if (!prev) result.added.push({ ruleId, standing: next.standing, after: next, ...extractMetrics(next) });
    else if (!next) result.removed.push({ ruleId, standing: prev.standing, before: prev, ...extractMetrics(prev) });
    else if (STANDING_RANK[next.standing] > STANDING_RANK[prev.standing]) {
      result.promoted.push({ ruleId, from: prev.standing, to: next.standing, before: prev, after: next, ...extractMetrics(next) });
    } else if (STANDING_RANK[next.standing] < STANDING_RANK[prev.standing]) {
      result.demoted.push({ ruleId, from: prev.standing, to: next.standing, before: prev, after: next, ...extractMetrics(next) });
    } else result.unchanged.push({ ruleId, standing: next.standing });
  }
  return result;
}

function isSyntheticSource(src) {
  if (!src || typeof src !== 'object') return false;
  if (src.synthetic === true || src.kind === 'synthetic' || src.kind === 'answer-key') return true;
  return SYNTHETIC_RE.test(String(src.source || src.corpus || ''));
}

function checkSyntheticPromotion(entry, minJudged, minLowerBound) {
  if (entry.synthetic === true || entry.syntheticOnly === true) {
    return 'synthetic-only evidence cannot promote a rule to blocking standing';
  }
  const label = String(entry.corpus || entry.sourceKind || entry.source || '');
  if (label && SYNTHETIC_RE.test(label)) {
    return `synthetic corpus "${label}" cannot promote a rule to blocking standing`;
  }
  if (!Array.isArray(entry.judged) || entry.judged.length === 0) return null;
  const realSources = entry.judged.filter((j) => !isSyntheticSource(j));
  if (realSources.length === 0) return 'all judged sources are synthetic; real third-party corpus evidence is required';
  if (realSources.length < entry.judged.length) {
    const real = sumJudgedSources(realSources);
    const realBound = real.n > 0 ? computeStanding({ rule: entry.ruleId, tp: real.tp, fp: real.fp, controlPairs: 1 }).lowerBound : null;
    if (real.n < minJudged || realBound === null || realBound < minLowerBound) {
      return `real non-synthetic evidence alone (n=${real.n}, lowerBound=${formatBound(realBound)}) is below the promotion bar`;
    }
  }
  return null;
}

function checkPromotionBar(item, minJudged, minLowerBound, violations) {
  const entry = item.after;
  const synMsg = checkSyntheticPromotion(entry, minJudged, minLowerBound);
  if (synMsg) violations.push({ code: 'synthetic_promotion', ruleId: item.ruleId, message: `${item.ruleId}: ${synMsg}` });
  if (entry.capAtWarning === true) {
    violations.push({ code: 'promotion_capped', ruleId: item.ruleId, message: `${item.ruleId}: entry is capped at warning and cannot be promoted to blocking` });
  }
  if (!(entry.controlPair === true || (Number(entry.controlPairs) || 0) > 0)) {
    violations.push({ code: 'missing_control_pair', ruleId: item.ruleId, message: `${item.ruleId}: blocking promotion requires a control pair` });
  }
  if (item.n < minJudged) {
    violations.push({ code: 'insufficient_judged_evidence', ruleId: item.ruleId, message: `${item.ruleId}: n=${item.n} judged findings is below minJudged=${minJudged}` });
  }
  if (item.lowerBound === null || item.lowerBound < minLowerBound) {
    violations.push({ code: 'precision_bound_below_threshold', ruleId: item.ruleId, message: `${item.ruleId}: 95% lower bound ${formatBound(item.lowerBound)} is below ${minLowerBound}` });
  }
}

function checkThresholdRatchet(beforeLedger, afterLedger, violations) {
  if (!beforeLedger.thresholds || typeof beforeLedger.thresholds !== 'object') return;
  if (!afterLedger.thresholds || typeof afterLedger.thresholds !== 'object') {
    violations.push({ code: 'threshold_loosened', ruleId: null, message: 'after ledger dropped thresholds block present in before ledger' });
    return;
  }
  for (const key of THRESHOLD_KEYS) {
    const prev = beforeLedger.thresholds[key];
    const next = afterLedger.thresholds[key];
    if (typeof prev === 'number' && (!Number.isFinite(next) || next < prev)) {
      violations.push({ code: 'threshold_loosened', ruleId: null, message: `threshold "${key}" loosened from ${prev} to ${String(next)}` });
    }
  }
}

function hasExplicitRegressionRecord(entry, override) {
  const hasReason = hasText(override && override.reason) || hasText(entry && entry.reason);
  const hasRef = hasText(override && override.evidenceRef) || hasText(entry && entry.evidenceRef);
  const hasTelemetry = Boolean((override && override.telemetryDemotion) || (entry && entry.telemetryDemotion));
  return hasReason && (hasRef || hasTelemetry);
}

function checkRegressions(diff, options, maxDemotions, violations) {
  for (const d of diff.demoted) {
    if (!isBlockingStanding(d.from)) continue;
    if (!hasExplicitRegressionRecord(d.after, options.demotionReasons && options.demotionReasons[d.ruleId])) {
      violations.push({ code: 'silent_blocking_regression', ruleId: d.ruleId, message: `${d.ruleId}: blocking rule downgraded (${d.from} -> ${d.to}) without explicit reason + evidenceRef/telemetryDemotion` });
    }
  }
  for (const r of diff.removed) {
    if (!isBlockingStanding(r.standing)) continue;
    if (!hasExplicitRegressionRecord(null, options.removalReasons && options.removalReasons[r.ruleId])) {
      violations.push({ code: 'silent_blocking_removal', ruleId: r.ruleId, message: `${r.ruleId}: blocking rule removed without explicit reason + evidenceRef/telemetryDemotion` });
    }
  }
  if (diff.demoted.length > maxDemotions && options.allowMassDemotion !== true) {
    violations.push({ code: 'mass_demotion_unreviewed', ruleId: null, message: `${diff.demoted.length} rules demoted exceeds maxUnreviewedDemotions=${maxDemotions} without allowMassDemotion` });
  }
}

function evaluateStandingRatchet(beforeLedger, afterLedger, options = {}) {
  const diff = diffStandingLedgers(beforeLedger, afterLedger);
  if (diff.status === 'NOT CHECKED') {
    return { status: 'NOT CHECKED', transitions: diff, violations: [{ code: 'invalid_ledger', ruleId: null, message: diff.reason }], requiresPr: false, summary: `NOT CHECKED: ${diff.reason}` };
  }
  const minJudged = Number.isFinite(options.minJudged) ? options.minJudged : DEFAULT_MIN_JUDGED;
  const minLowerBound = Number.isFinite(options.minLowerBound) ? options.minLowerBound : PROVEN_BOUND;
  const maxDemotions = Number.isFinite(options.maxUnreviewedDemotions) ? options.maxUnreviewedDemotions : DEFAULT_MAX_UNREVIEWED_DEMOTIONS;
  const violations = [];
  checkThresholdRatchet(beforeLedger, afterLedger, violations);
  for (const p of diff.promoted) if (isBlockingStanding(p.to)) checkPromotionBar(p, minJudged, minLowerBound, violations);
  for (const a of diff.added) if (isBlockingStanding(a.standing)) checkPromotionBar(a, minJudged, minLowerBound, violations);
  checkRegressions(diff, options, maxDemotions, violations);

  const hasChanges = diff.promoted.length + diff.demoted.length + diff.added.length + diff.removed.length > 0;
  const status = violations.length > 0 ? 'BLOCKED' : 'PASSED';
  const summary = `${status}: promoted=${diff.promoted.length}, demoted=${diff.demoted.length}, added=${diff.added.length}, removed=${diff.removed.length}, unchanged=${diff.unchanged.length}, violations=${violations.length}`;
  return { status, transitions: diff, violations, requiresPr: status === 'PASSED' && hasChanges, summary };
}

function formatTransitionRows(items, includeReason) {
  return items.map((item) => {
    const tr = item.from ? `${item.from} -> ${item.to}` : item.standing;
    const base = `| \`${item.ruleId}\` | ${tr} | ${item.n} | ${item.tp} | ${item.fp} | ${formatBound(item.lowerBound)} |`;
    if (!includeReason) return base;
    return `${base} ${String((item.after && item.after.reason) || 'unspecified').replace(/\|/g, '\\|')} |`;
  });
}

function buildStandingChangePrSummary(ratchetResult) {
  if (!ratchetResult || ratchetResult.status === 'NOT CHECKED') {
    return `## Nightly Rule Standing Update\n\nStatus: **NOT CHECKED** — ${(ratchetResult && ratchetResult.summary) || 'invalid ratchet evaluation result'}\n`;
  }
  const { transitions: t, violations = [], status } = ratchetResult;
  const lines = [
    '## Nightly Rule Standing Update', '',
    `Status: **${status}** | Promoted: ${t.promoted.length} | Demoted: ${t.demoted.length} | Added: ${t.added.length} | Removed: ${t.removed.length} | Unchanged: ${t.unchanged.length}`,
  ];
  if (violations.length > 0) lines.push('', '### Ratchet Violations', ...violations.map((v) => `- \`${v.code}\`: ${v.message}`));
  if (t.promoted.length > 0) {
    lines.push('', '### Promoted Rules', '| Rule ID | Transition | Judged (n) | TP | FP | 95% Lower Bound |', '| --- | --- | ---: | ---: | ---: | ---: |', ...formatTransitionRows(t.promoted, false));
  }
  if (t.demoted.length > 0) {
    lines.push('', '### Demoted Rules', '| Rule ID | Transition | Judged (n) | TP | FP | 95% Lower Bound | Reason |', '| --- | --- | ---: | ---: | ---: | ---: | --- |', ...formatTransitionRows(t.demoted, true));
  }
  if (t.added.length > 0) lines.push('', '### Added Rules', ...t.added.map((a) => `- \`${a.ruleId}\` (${a.standing}; n=${a.n}, tp=${a.tp}, fp=${a.fp}, lowerBound=${formatBound(a.lowerBound)})`));
  if (t.removed.length > 0) lines.push('', '### Removed Rules', ...t.removed.map((r) => `- \`${r.ruleId}\` (was ${r.standing}; n=${r.n}, tp=${r.tp}, fp=${r.fp}, lowerBound=${formatBound(r.lowerBound)})`));
  if (t.promoted.length + t.demoted.length + t.added.length + t.removed.length === 0) {
    lines.push('', `No standing transitions detected across ${t.unchanged.length} rules. No PR required.`);
  }
  return `${lines.join('\n')}\n`;
}

module.exports = {
  DEFAULT_MIN_JUDGED, DEFAULT_MAX_UNREVIEWED_DEMOTIONS,
  diffStandingLedgers, evaluateStandingRatchet, buildStandingChangePrSummary,
};
