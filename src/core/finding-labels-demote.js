'use strict';
/** ADR-025 Stage 3 demote-only standing applier & protected-family human-review queue guard (GT-F.223). */
const { PROVEN_BOUND, STANDINGS, countStandings, wilsonLowerBound, protectedFamilyFor, getProtectedSecurityFamily } = require('./rule-standing');
const { canonicalJson } = require('./dsse-envelope');

const STANDING_RANK = Object.freeze({ unproven: 0, warning: 1, proven: 2 });
const STEP_DOWN = Object.freeze({ proven: 'warning', warning: 'unproven' });
const DEFAULT_THRESHOLDS = Object.freeze({ minSample: 10, minDistinctOrgs: 5, wilsonBar: PROVEN_BOUND, wilsonUpperBar: null, maxAgeDays: 14 });
const EXTRA_PROTECTED_LEADS = Object.freeze({
  secrets: 'secrets', secret: 'secrets', secretscan: 'secrets', secretscanner: 'secrets', secretrotation: 'secrets', credential: 'secrets', credentials: 'secrets',
  supplychain: 'supply-chain', dependencies: 'supply-chain', dependency: 'supply-chain', sbom: 'supply-chain',
  crossfiletaint: 'injection', livesqlinjection: 'injection', livexss: 'injection', livepathtraversal: 'injection',
  promptsafety: 'injection', sqli: 'injection', xss: 'injection', ssrf: 'injection', injection: 'injection',
});
const PROTECTED_LEAD_TOKENS = Object.freeze({
  secrets: ['secret', 'secrets', 'credential', 'credentials'],
  injection: ['injection', 'sqli', 'xss', 'ssrf', 'xxe', 'traversal', 'rce', 'ssti'],
  'supply-chain': ['sbom', 'dependency', 'dependencies'],
});
const [DAY_MS, FUTURE_SKEW_MS, MUTABLE_DEMOTE_KEYS] = [86400000, 5 * 60 * 1000, ['standing', 'demoted', 'reason', 'telemetryDemotion']];
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const round4 = (n) => (n === null || !Number.isFinite(n) ? null : Math.round(n * 10000) / 10000);
const normToken = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const isNonNegFinite = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const validProb = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1;
const leadTokensOf = (ruleId) => String(ruleId || '').split(':')[0].replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const stripKeys = (obj, keys) => Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)));
const wilsonUpperBound = (tp, n) => {
  if (!(n > 0) || !isNonNegFinite(tp) || tp > n) return null;
  const compLower = wilsonLowerBound(n - tp, n);
  return compLower === null || !Number.isFinite(compLower) ? null : Math.min(1, Math.max(0, 1 - compLower));
};

function resolveProtectedFamily({ ruleId, module, cls, family }, ledgerProtectedFamilies = null) {
  const direct = getProtectedSecurityFamily(ruleId, { module, cls, family }) || protectedFamilyFor({ module, rule: ruleId, cls });
  if (direct) return direct;
  const [lead, modTok, famTok] = [normToken(String(ruleId || '').split(':')[0]), normToken(module), normToken(family)];
  for (const tok of [famTok, lead, modTok]) if (tok && Object.prototype.hasOwnProperty.call(EXTRA_PROTECTED_LEADS, tok)) return EXTRA_PROTECTED_LEADS[tok];
  const lToks = leadTokensOf(ruleId);
  for (const [fam, words] of Object.entries(PROTECTED_LEAD_TOKENS)) if (lToks.some((t) => words.includes(t))) return fam;
  if (lToks.includes('supply') && lToks.includes('chain')) return 'supply-chain';
  if (isPlainObject(ledgerProtectedFamilies)) {
    for (const [fam, modules] of Object.entries(ledgerProtectedFamilies)) {
      if (famTok && normToken(fam) === famTok) return fam;
      if (Array.isArray(modules) && modules.some((m) => { const mt = normToken(m); return Boolean(mt) && ((Boolean(modTok) && mt === modTok) || (Boolean(lead) && mt === lead) || (Boolean(famTok) && mt === famTok)); })) return fam;
    }
  }
  return null;
}

const notChecked = (reason, thresholds = null) => ({
  status: 'NOT_CHECKED', reason, demoteOnly: true, thresholds,
  summary: { evaluatedRules: 0, demotedCount: 0, humanReviewCount: 0, heldOrgFloorCount: 0, unchangedCount: 0, unknownRulesCount: 0 },
  demotions: [], humanReviewQueue: [], heldOrgFloor: [], unchanged: [], updatedStanding: null,
});

function validateStandingLedger(ledger) {
  if (!isPlainObject(ledger) || !Array.isArray(ledger.rules)) return { ok: false, reason: 'invalid_standing_ledger' };
  const byRule = new Map();
  for (let i = 0; i < ledger.rules.length; i += 1) {
    const e = ledger.rules[i];
    if (!isPlainObject(e) || typeof e.ruleId !== 'string' || !e.ruleId.trim()) return { ok: false, reason: `invalid_standing_entry:index_${i}` };
    if (!STANDINGS.includes(e.standing)) return { ok: false, reason: `invalid_standing_value:${e.ruleId}:${String(e.standing)}` };
    if (byRule.has(e.ruleId)) return { ok: false, reason: `duplicate_standing_rule:${e.ruleId}` };
    byRule.set(e.ruleId, e);
  }
  return { ok: true, byRule };
}

function resolveThresholds(precisionReport, opts) {
  if (precisionReport.thresholds !== undefined && !isPlainObject(precisionReport.thresholds)) return { ok: false, reason: 'invalid_threshold:report_thresholds' };
  const repT = isPlainObject(precisionReport.thresholds) ? precisionReport.thresholds : {};
  if (repT.minSample !== undefined && (!Number.isInteger(repT.minSample) || repT.minSample < DEFAULT_THRESHOLDS.minSample)) return { ok: false, reason: 'threshold_below_policy_floor:minSample' };
  if (repT.minDistinctOrgs !== undefined && (!Number.isInteger(repT.minDistinctOrgs) || repT.minDistinctOrgs < DEFAULT_THRESHOLDS.minDistinctOrgs)) return { ok: false, reason: 'threshold_below_policy_floor:minDistinctOrgs' };
  if (repT.wilsonBar !== undefined && (!validProb(repT.wilsonBar) || repT.wilsonBar > DEFAULT_THRESHOLDS.wilsonBar)) return { ok: false, reason: 'threshold_below_policy_floor:wilsonBar' };
  const [minSample, minDistinctOrgs, wilsonBar] = [opts.minSample ?? repT.minSample ?? DEFAULT_THRESHOLDS.minSample, opts.minDistinctOrgs ?? repT.minDistinctOrgs ?? DEFAULT_THRESHOLDS.minDistinctOrgs, opts.wilsonBar ?? repT.wilsonBar ?? DEFAULT_THRESHOLDS.wilsonBar];
  const [wilsonUpperBar, maxAgeDays] = [opts.wilsonUpperBar !== undefined ? opts.wilsonUpperBar : DEFAULT_THRESHOLDS.wilsonUpperBar, opts.maxAgeDays !== undefined ? opts.maxAgeDays : DEFAULT_THRESHOLDS.maxAgeDays];
  if (!Number.isInteger(minSample) || minSample < 1) return { ok: false, reason: 'invalid_threshold:minSample' };
  if (!Number.isInteger(minDistinctOrgs) || minDistinctOrgs < 1) return { ok: false, reason: 'invalid_threshold:minDistinctOrgs' };
  if (!validProb(wilsonBar)) return { ok: false, reason: 'invalid_threshold:wilsonBar' };
  if (wilsonUpperBar !== null && !validProb(wilsonUpperBar)) return { ok: false, reason: 'invalid_threshold:wilsonUpperBar' };
  if (maxAgeDays !== null && !isNonNegFinite(maxAgeDays)) return { ok: false, reason: 'invalid_threshold:maxAgeDays' };
  return { ok: true, thresholds: { minSample, minDistinctOrgs, wilsonBar, ...(wilsonUpperBar !== null ? { wilsonUpperBar } : {}), maxAgeDays } };
}

function validatePrecisionReport(report, thresholds, opts) {
  if (!isPlainObject(report)) return { ok: false, reason: 'invalid_precision_report' };
  if (report.stale === true) return { ok: false, reason: 'stale_precision_report' };
  if (report.status !== 'ok') return { ok: false, reason: `precision_report_not_ok:${String(report.status || 'missing')}` };
  if (!Array.isArray(report.rules) || report.rules.length === 0) return { ok: false, reason: 'empty_precision_rules' };
  const nowMs = opts.now === undefined ? Date.now() : (typeof opts.now === 'string' ? Date.parse(opts.now) : (typeof opts.now === 'number' ? opts.now : NaN));
  if (!Number.isFinite(nowMs)) return { ok: false, reason: 'invalid_now_option' };
  const stamp = report.generatedAt ?? report.asOf ?? null;
  if (stamp !== null) {
    const ts = Date.parse(String(stamp));
    if (!Number.isFinite(ts)) return { ok: false, reason: 'invalid_precision_timestamp' };
    if (ts > nowMs + FUTURE_SKEW_MS) return { ok: false, reason: 'future_precision_timestamp' };
    if (thresholds.maxAgeDays !== null && nowMs - ts > thresholds.maxAgeDays * DAY_MS) return { ok: false, reason: 'stale_precision_report' };
  } else if (opts.requireTimestamp === true) return { ok: false, reason: 'missing_precision_timestamp' };
  const byRule = new Map();
  for (let i = 0; i < report.rules.length; i += 1) {
    const r = report.rules[i];
    if (!isPlainObject(r) || typeof r.ruleId !== 'string' || !r.ruleId.trim()) return { ok: false, reason: `malformed_precision_entry:index_${i}` };
    if (byRule.has(r.ruleId)) return { ok: false, reason: `duplicate_precision_rule:${r.ruleId}` };
    const rec = typeof r.recommendedStanding === 'string' ? r.recommendedStanding.trim().toLowerCase() : '';
    if (rec === 'proven' || rec === 'blocking' || (typeof r.action === 'string' && r.action.toLowerCase().includes('promote'))) return { ok: false, reason: `promotion_attempt_rejected:${r.ruleId}` };
    const unsure = r.unsure === undefined ? 0 : r.unsure;
    if (!isNonNegFinite(r.tp) || !isNonNegFinite(r.fp) || !isNonNegFinite(unsure) || !isNonNegFinite(r.distinctOrgs)) return { ok: false, reason: `malformed_precision_counts:${r.ruleId}` };
    const hasW = r.effectiveN !== undefined || r.weightedTp !== undefined || r.weightedFp !== undefined;
    if (hasW && (!isNonNegFinite(r.weightedTp) || !isNonNegFinite(r.weightedFp) || !isNonNegFinite(r.effectiveN) || r.weightedTp > r.effectiveN + 1e-6 || r.weightedFp > r.effectiveN + 1e-6 || r.weightedTp > r.tp + 1e-6 || r.weightedFp > r.fp + unsure + 1e-6 || Math.abs((r.weightedTp + r.weightedFp) - r.effectiveN) > 1e-3)) {
      return { ok: false, reason: `malformed_weighted_counts:${r.ruleId}` };
    }
    byRule.set(r.ruleId, { ...r, unsure });
  }
  return { ok: true, byRule };
}

function verifyDemoteOnlyInvariant(beforeStanding, afterStanding, opts = {}) {
  const [bCheck, aCheck] = [validateStandingLedger(beforeStanding), validateStandingLedger(afterStanding)];
  if (!bCheck.ok) return { ok: false, reason: bCheck.reason };
  if (!aCheck.ok) return { ok: false, reason: aCheck.reason };
  if (bCheck.byRule.size !== aCheck.byRule.size) return { ok: false, reason: 'rule_count_changed' };
  if (canonicalJson(stripKeys(beforeStanding, ['rules', 'counts'])) !== canonicalJson(stripKeys(afterStanding, ['rules', 'counts']))) return { ok: false, reason: 'top_level_metadata_mutated' };
  if (canonicalJson(afterStanding.counts) !== canonicalJson(countStandings(afterStanding.rules))) return { ok: false, reason: 'counts_mismatch' };
  const ledgerProtected = beforeStanding.protectedFamilies || null;
  for (const [ruleId, prev] of bCheck.byRule.entries()) {
    const next = aCheck.byRule.get(ruleId);
    if (!next) return { ok: false, reason: `rule_removed:${ruleId}` };
    const [pRank, nRank] = [STANDING_RANK[prev.standing], STANDING_RANK[next.standing]];
    if (nRank > pRank) return { ok: false, reason: `promotion_detected:${ruleId}:${prev.standing}->${next.standing}` };
    if (prev.standing !== 'proven' && next.standing === 'proven') return { ok: false, reason: `new_proven_detected:${ruleId}` };
    if (pRank - nRank > 1) return { ok: false, reason: `multi_step_demotion:${ruleId}:${prev.standing}->${next.standing}` };
    if (nRank === pRank) { if (canonicalJson(next) !== canonicalJson(prev)) return { ok: false, reason: `unchanged_rule_mutated:${ruleId}` }; continue; }
    if (next.demoted !== true) return { ok: false, reason: `demoted_flag_missing:${ruleId}` };
    if (canonicalJson(stripKeys(prev, MUTABLE_DEMOTE_KEYS)) !== canonicalJson(stripKeys(next, MUTABLE_DEMOTE_KEYS))) return { ok: false, reason: `demoted_rule_field_mutated:${ruleId}` };
    if (opts.checkProtected !== false) {
      const fam = resolveProtectedFamily({ ruleId, module: prev.module, cls: prev.cls, family: prev.protectedFamily }, ledgerProtected) || resolveProtectedFamily({ ruleId, module: next.module, cls: next.cls, family: next.protectedFamily }, ledgerProtected);
      if (fam) return { ok: false, reason: `protected_family_auto_demoted:${ruleId}:${fam}` };
    }
  }
  return { ok: true, reason: null };
}

function evaluateRulePrecision(entry, standingEntry, thresholds, ledgerProtected) {
  const [judgedN, hasW] = [entry.tp + entry.fp + entry.unsure, entry.effectiveN !== undefined];
  const samples = hasW ? round4(entry.effectiveN) : judgedN;
  const [tpEff, fpEff] = [hasW ? Math.min(entry.weightedTp, samples) : entry.tp, hasW ? entry.weightedFp : entry.fp];
  const [fieldPrecision, wilsonLower95, wilsonUpper] = samples > 0 ? [round4(tpEff / samples), round4(wilsonLowerBound(tpEff, samples)), round4(wilsonUpperBound(tpEff, samples))] : [null, null, null];
  const module = (standingEntry && standingEntry.module) || entry.module || null;
  const protectedFamily = resolveProtectedFamily({ ruleId: entry.ruleId, module: standingEntry && standingEntry.module, cls: standingEntry && standingEntry.cls, family: standingEntry && standingEntry.protectedFamily }, ledgerProtected)
    || resolveProtectedFamily({ ruleId: entry.ruleId, module: entry.module, cls: entry.cls, family: entry.protectedFamily }, ledgerProtected);
  const metrics = { ruleId: entry.ruleId, module, tp: entry.tp, fp: entry.fp, unsure: entry.unsure, samples, judgedN, distinctOrgs: entry.distinctOrgs, fieldPrecision, wilsonLower95, wilsonUpper };
  if (fpEff === 0 && entry.unsure === 0) return { kind: 'unchanged', reason: 'no_false_positives_demote_only', protectedFamily, metrics };
  if (samples < thresholds.minSample) return { kind: 'unchanged', reason: 'sample_below_floor', protectedFamily, metrics };
  const lowerBreached = wilsonLower95 !== null && wilsonLower95 < thresholds.wilsonBar;
  const upperBreached = thresholds.wilsonUpperBar == null || (wilsonUpper !== null && wilsonUpper < thresholds.wilsonUpperBar);
  if (!lowerBreached || !upperBreached) return { kind: 'unchanged', reason: 'precision_meets_bar_demote_only', protectedFamily, metrics };
  if (protectedFamily) return { kind: 'human_review', reason: `protected_family_human_queue_only:${protectedFamily}`, protectedFamily, metrics };
  if (entry.distinctOrgs < thresholds.minDistinctOrgs) return { kind: 'hold_org_floor', reason: `org_floor_unmet(${entry.distinctOrgs}<${thresholds.minDistinctOrgs})`, protectedFamily: null, metrics };
  if (!standingEntry) return { kind: 'unknown_rule', reason: 'rule_not_in_standing_ledger', protectedFamily: null, metrics };
  if (standingEntry.demoted === true) return { kind: 'unchanged', reason: 'already_demoted', protectedFamily: null, metrics };
  const nextStanding = STEP_DOWN[standingEntry.standing] || null;
  return nextStanding ? { kind: 'demote', from: standingEntry.standing, to: nextStanding, reason: 'field_precision_below_bar', protectedFamily: null, metrics } : { kind: 'unchanged', reason: 'already_at_lowest_standing', protectedFamily: null, metrics };
}

function planLabelDemotions(standingLedger, precisionReport, opts = {}) {
  const sCheck = validateStandingLedger(standingLedger);
  if (!sCheck.ok) return notChecked(sCheck.reason);
  const tCheck = resolveThresholds(isPlainObject(precisionReport) ? precisionReport : {}, opts);
  if (!tCheck.ok) return notChecked(tCheck.reason);
  const pCheck = validatePrecisionReport(precisionReport, tCheck.thresholds, opts);
  if (!pCheck.ok) return notChecked(pCheck.reason, tCheck.thresholds);
  const [demotions, humanReviewQueue, heldOrgFloor, unchanged, demotionByRule, evalReasonByRule] = [[], [], [], [], new Map(), new Map()];
  let unknownRulesCount = 0;
  const ledgerProtected = standingLedger.protectedFamilies || null;
  for (const ruleId of [...pCheck.byRule.keys()].sort(cmpStr)) {
    const sEntry = sCheck.byRule.get(ruleId) || null;
    const ev = evaluateRulePrecision(pCheck.byRule.get(ruleId), sEntry, tCheck.thresholds, ledgerProtected);
    evalReasonByRule.set(ruleId, ev.reason);
    if (ev.kind === 'human_review') { humanReviewQueue.push({ ...ev.metrics, currentStanding: sEntry ? sEntry.standing : 'unknown', protectedFamily: ev.protectedFamily, reason: ev.reason }); if (!sEntry) unknownRulesCount += 1; }
    else if (ev.kind === 'demote') { const rec = { ...ev.metrics, from: ev.from, to: ev.to, reason: ev.reason }; demotions.push(rec); demotionByRule.set(ruleId, rec); }
    else if (ev.kind === 'hold_org_floor') { heldOrgFloor.push({ ...ev.metrics, currentStanding: sEntry ? sEntry.standing : 'unknown', reason: ev.reason }); if (!sEntry) unknownRulesCount += 1; }
    else if (ev.kind === 'unknown_rule') unknownRulesCount += 1;
  }
  const updatedRules = [...sCheck.byRule.values()].sort((a, b) => cmpStr(a.ruleId, b.ruleId)).map((rule) => {
    const dem = demotionByRule.get(rule.ruleId);
    if (!dem) { unchanged.push({ ruleId: rule.ruleId, standing: rule.standing, reason: evalReasonByRule.get(rule.ruleId) || 'not_in_precision_report' }); return { ...rule }; }
    const base = typeof rule.reason === 'string' && rule.reason.trim() ? `${rule.reason}; ` : '';
    const note = `demoted by ADR-025 field labels (${dem.from}->${dem.to}; tp=${dem.tp}, fp=${dem.fp}, unsure=${dem.unsure}, samples=${dem.samples}, orgs=${dem.distinctOrgs}, wilsonLower95=${dem.wilsonLower95})`;
    return { ...rule, standing: dem.to, demoted: true, reason: `${base}${note}`, telemetryDemotion: { source: 'adr-025-field-labels', from: dem.from, to: dem.to, tp: dem.tp, fp: dem.fp, unsure: dem.unsure, samples: dem.samples, distinctOrgs: dem.distinctOrgs, fieldPrecision: dem.fieldPrecision, wilsonLower95: dem.wilsonLower95, wilsonUpper: dem.wilsonUpper, reason: dem.reason } };
  });
  const updatedStanding = { ...standingLedger, counts: countStandings(updatedRules), rules: updatedRules };
  const invariant = verifyDemoteOnlyInvariant(standingLedger, updatedStanding);
  if (!invariant.ok) return notChecked(`demote_only_invariant_violation:${invariant.reason}`, tCheck.thresholds);
  return { status: 'PASSED', reason: null, demoteOnly: true, thresholds: tCheck.thresholds, summary: { evaluatedRules: pCheck.byRule.size, demotedCount: demotions.length, humanReviewCount: humanReviewQueue.length, heldOrgFloorCount: heldOrgFloor.length, unchangedCount: unchanged.length, unknownRulesCount }, demotions, humanReviewQueue, heldOrgFloor, unchanged, updatedStanding };
}

function renderStandingLedger(ledger) {
  const { rules, ...head } = ledger;
  const rows = Array.isArray(rules) ? rules : [];
  const ruleBlock = rows.length ? `[\n${rows.map((r) => `    ${JSON.stringify(r)}`).join(',\n')}\n  ]` : '[]';
  if (Object.keys(head).length === 0) return `{\n  "rules": ${ruleBlock}\n}\n`;
  return `${JSON.stringify(head, null, 2).replace(/\n}$/, `,\n  "rules": ${ruleBlock}\n}`)}\n`;
}

module.exports = { DEFAULT_THRESHOLDS, wilsonUpperBound, resolveProtectedFamily, verifyDemoteOnlyInvariant, planLabelDemotions, renderStandingLedger };
