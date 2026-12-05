'use strict';

/**
 * ADR-034 dual-judge adjudication and rule-standing rollup.
 * Enforces independent judges, independent third-party adjudication on
 * disagreement, unsure-penalized precision, and canonical Wilson 95% lower
 * bound delegated to `src/core/rule-standing.js`.
 */

const { wilsonLowerBound, MIN_JUDGED, PROVEN_BOUND } = require('./rule-standing');

const ALLOWED_VERDICTS = Object.freeze(['tp', 'fp', 'unsure']);
const VERDICT_SET = new Set(ALLOWED_VERDICTS);

function normalizeToken(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeRuleId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed !== '__unknown__' ? trimmed : null;
}

function normalizeJudge(entry) {
  if (!entry || typeof entry !== 'object') return { present: false, valid: false, reasonCode: 'MISSING_JUDGE' };
  const judgeId = normalizeToken(entry.judgeId);
  if (!judgeId) return { present: true, valid: false, reasonCode: 'MISSING_JUDGE_ID' };
  const verdict = normalizeToken(entry.verdict);
  if (!verdict || !VERDICT_SET.has(verdict)) return { present: true, valid: false, reasonCode: 'INVALID_VERDICT', judgeId };
  return { present: true, valid: true, judgeId, verdict, model: normalizeToken(entry.model), provider: normalizeToken(entry.provider) };
}

function findIndependenceViolation(first, second, reasonCode) {
  if (first.judgeId === second.judgeId) return { reasonCode, detail: `duplicate judgeId "${first.judgeId}"` };
  if (first.model && second.model && first.model === second.model) return { reasonCode, detail: `shared model "${first.model}"` };
  if (first.provider && second.provider && first.provider === second.provider) return { reasonCode, detail: `shared provider "${first.provider}"` };
  return null;
}

function buildResult(base, o) {
  return {
    findingId: base.findingId, ruleId: base.ruleId, status: o.status,
    reasonCode: o.reasonCode, reason: o.reason, verdict: o.verdict ?? null,
    countsAgainstPrecision: o.verdict ? o.verdict !== 'tp' : false,
    agreed: Boolean(o.agreed), adjudicated: Boolean(o.adjudicated),
    resolved: Boolean(o.resolved), requiresAdjudication: Boolean(o.requiresAdjudication),
    pair: o.pair || null,
  };
}

function resolveDisagreement(base, a, b, rawAdjudicator, pair) {
  if (rawAdjudicator === undefined || rawAdjudicator === null) {
    return buildResult(base, {
      status: 'NOT CHECKED', reasonCode: 'PENDING_ADJUDICATION', requiresAdjudication: true, pair,
      reason: `judge disagreement (${a.verdict} vs ${b.verdict}) awaits an independent third adjudicator`,
    });
  }
  const adj = normalizeJudge(rawAdjudicator);
  if (!adj.valid) {
    return buildResult(base, {
      status: 'NOT CHECKED', reasonCode: 'INVALID_ADJUDICATOR', requiresAdjudication: true, pair,
      reason: 'adjudicator must supply a judgeId and an allowed verdict (tp, fp, unsure)',
    });
  }
  const violation = findIndependenceViolation(adj, a, 'NON_INDEPENDENT_ADJUDICATOR')
    || findIndependenceViolation(adj, b, 'NON_INDEPENDENT_ADJUDICATOR');
  if (violation) {
    return buildResult(base, {
      status: 'BLOCKED', reasonCode: violation.reasonCode, requiresAdjudication: true, pair,
      reason: `adjudicator is not independent: ${violation.detail}`,
    });
  }
  return buildResult(base, {
    status: 'PASSED', reasonCode: 'ADJUDICATED', verdict: adj.verdict, adjudicated: true, resolved: true, pair,
    reason: `disagreement (${a.verdict} vs ${b.verdict}) resolved as "${adj.verdict}" by independent adjudicator`,
  });
}

/** Enforce ADR-034 dual-judge rules on a single sampled finding record. */
function adjudicateFindingJudgments(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return buildResult({ findingId: null, ruleId: null }, {
      status: 'NOT CHECKED', reasonCode: 'INVALID_RECORD', reason: 'finding judgment record must be an object',
    });
  }
  const base = { findingId: typeof record.findingId === 'string' ? record.findingId : null, ruleId: normalizeRuleId(record.ruleId) };
  if (!base.ruleId) {
    return buildResult(base, {
      status: 'NOT CHECKED', reasonCode: 'MISSING_RULE_ID', reason: 'finding judgment record must include a non-empty string ruleId',
    });
  }
  const a = normalizeJudge(record.judgeA);
  const b = normalizeJudge(record.judgeB);
  if (!a.present || !b.present) {
    return buildResult(base, {
      status: 'NOT CHECKED', reasonCode: 'MISSING_SECOND_JUDGE', reason: 'two independent judges are required for every sampled finding',
    });
  }
  if (!a.valid || !b.valid) {
    return buildResult(base, {
      status: 'NOT CHECKED', reasonCode: !a.valid ? a.reasonCode : b.reasonCode,
      reason: 'both judges must supply a judgeId and an allowed verdict (tp, fp, unsure)',
    });
  }
  const pairViolation = findIndependenceViolation(a, b, 'NON_INDEPENDENT_JUDGES');
  if (pairViolation) {
    return buildResult(base, {
      status: 'BLOCKED', reasonCode: pairViolation.reasonCode, reason: `judges are not independent: ${pairViolation.detail}`,
    });
  }
  const pair = [a.verdict, b.verdict];
  if (a.verdict === b.verdict) {
    return buildResult(base, {
      status: 'PASSED', reasonCode: 'CONSENSUS', reason: `independent consensus verdict "${a.verdict}"`,
      verdict: a.verdict, agreed: true, resolved: true, pair,
    });
  }
  return resolveDisagreement(base, a, b, record.adjudicator, pair);
}

/** Exact Wilson 95% lower bound delegated to `src/core/rule-standing.js`. */
function computeWilsonLowerBound(successes, total) {
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(successes) || successes < 0 || successes > total) return 0;
  const bound = wilsonLowerBound(successes, total);
  return bound === null ? 0 : bound;
}

function computeCohenKappa(pairs) {
  const n = pairs.length;
  if (n === 0) return null;
  let agree = 0;
  const countA = Object.create(null);
  const countB = Object.create(null);
  for (const [x, y] of pairs) {
    if (x === y) agree += 1;
    countA[x] = (countA[x] || 0) + 1;
    countB[y] = (countB[y] || 0) + 1;
  }
  const po = agree / n;
  const pe = ALLOWED_VERDICTS.reduce((sum, label) => sum + ((countA[label] || 0) / n) * ((countB[label] || 0) / n), 0);
  return pe >= 1 ? null : (po - pe) / (1 - pe);
}

function collectBlockingReasons({ ruleUnparsed, pendingAdjudication, blockedJudgments, notCheckedJudgments, missingRuleId, total, lb, opts }) {
  const reasons = [];
  if (ruleUnparsed > 0) reasons.push('UNPARSED_FILES_PRESENT');
  if (missingRuleId > 0) reasons.push('MISSING_RULE_ID');
  if (pendingAdjudication > 0) reasons.push('PENDING_ADJUDICATION');
  if (notCheckedJudgments > pendingAdjudication) reasons.push('INCOMPLETE_JUDGMENTS');
  if (blockedJudgments > 0) reasons.push('BLOCKED_JUDGMENTS');
  if (total < opts.minJudged) reasons.push('INSUFFICIENT_SAMPLE');
  if (lb < opts.minWilsonLb) reasons.push('WILSON_BELOW_THRESHOLD');
  return reasons;
}

function evaluateRuleBucket(ruleId, bucket, opts) {
  let tp = 0, fp = 0, unsure = 0, agreed = 0, adjudicated = 0;
  let pendingAdjudication = 0, blockedJudgments = 0, notCheckedJudgments = 0, missingRuleId = 0;
  let ruleUnparsed = opts.unparsedFiles;
  const pairs = [];
  for (const rec of bucket) {
    if (rec && rec.unparsed === true) { ruleUnparsed += 1; continue; }
    if (rec && Number.isFinite(rec.unparsedFiles) && rec.unparsedFiles > 0) ruleUnparsed += rec.unparsedFiles;
    const outcome = adjudicateFindingJudgments(rec);
    if (outcome.pair) pairs.push(outcome.pair);
    if (outcome.resolved) {
      if (outcome.verdict === 'tp') tp += 1;
      else if (outcome.verdict === 'fp') fp += 1;
      else unsure += 1;
      if (outcome.agreed) agreed += 1;
      if (outcome.adjudicated) adjudicated += 1;
    } else if (outcome.status === 'BLOCKED') {
      blockedJudgments += 1;
    } else {
      notCheckedJudgments += 1;
      if (outcome.reasonCode === 'PENDING_ADJUDICATION') pendingAdjudication += 1;
      if (outcome.reasonCode === 'MISSING_RULE_ID') missingRuleId += 1;
    }
  }
  const total = tp + fp + unsure;
  const lb = computeWilsonLowerBound(tp, total);
  const effectiveMissing = missingRuleId + (ruleId === '__unknown__' && missingRuleId === 0 ? 1 : 0);
  const blockingReasons = collectBlockingReasons({
    ruleUnparsed, pendingAdjudication, blockedJudgments, notCheckedJudgments, missingRuleId: effectiveMissing, total, lb, opts,
  });
  const hasNotChecked = ruleUnparsed > 0 || pendingAdjudication > 0 || notCheckedJudgments > 0 || effectiveMissing > 0;
  const incomplete = hasNotChecked || total === 0;
  const standing = blockingReasons.length === 0 ? 'proven' : (incomplete ? 'NOT CHECKED' : 'advisory');
  const status = standing === 'proven' ? 'PASSED' : (blockedJudgments > 0 && !hasNotChecked ? 'BLOCKED' : (incomplete ? 'NOT CHECKED' : 'ADVISORY'));
  return {
    ruleId, tp, fp, unsure, total, precision: total > 0 ? tp / total : 0, wilsonLowerBound: lb,
    cohenKappa: computeCohenKappa(pairs), agreed, adjudicated, pendingAdjudication, blockedJudgments,
    notCheckedJudgments, unparsedFiles: ruleUnparsed, standing, status,
    promotionEligible: standing === 'proven', blockingReasons,
  };
}

function normalizeRollupOptions(options) {
  const safeOptions = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  return {
    minJudged: Number.isFinite(safeOptions.minJudged) && safeOptions.minJudged >= MIN_JUDGED ? safeOptions.minJudged : MIN_JUDGED,
    minWilsonLb: Number.isFinite(safeOptions.minWilsonLb) && safeOptions.minWilsonLb >= PROVEN_BOUND && safeOptions.minWilsonLb <= 1
      ? safeOptions.minWilsonLb : PROVEN_BOUND,
    unparsedFiles: Number.isFinite(safeOptions.unparsedFiles) && safeOptions.unparsedFiles > 0 ? safeOptions.unparsedFiles : 0,
  };
}

function computeRollupStatus(ruleList, opts) {
  if (ruleList.length === 0 || opts.unparsedFiles > 0 || ruleList.some((e) => e.status === 'NOT CHECKED')) return 'NOT CHECKED';
  if (ruleList.some((e) => e.status === 'BLOCKED')) return 'BLOCKED';
  return ruleList.every((e) => e.status === 'PASSED') ? 'PASSED' : 'ADVISORY';
}

/** Aggregate dual-judge outcomes per rule and determine standing eligibility. */
function rollupRuleStandingFromJudgments(records, options = {}) {
  const opts = normalizeRollupOptions(options);
  const rules = Object.create(null);
  const ruleList = [];
  const summary = { totalRules: 0, provenRules: 0, advisoryRules: 0, notCheckedRules: 0, pendingAdjudication: 0, blockedJudgments: 0 };
  const thresholds = { minJudged: opts.minJudged, minWilsonLb: opts.minWilsonLb };
  if (!Array.isArray(records)) {
    return { status: 'NOT CHECKED', reasonCode: 'INVALID_RECORDS', thresholds, unparsedFiles: opts.unparsedFiles, rules, ruleList, summary };
  }
  const grouped = new Map();
  for (const rec of records) {
    const key = (rec && normalizeRuleId(rec.ruleId)) || '__unknown__';
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(rec);
  }
  for (const ruleId of [...grouped.keys()].sort()) {
    const entry = evaluateRuleBucket(ruleId, grouped.get(ruleId), opts);
    rules[ruleId] = entry;
    ruleList.push(entry);
    summary.totalRules += 1;
    if (entry.standing === 'proven') summary.provenRules += 1;
    else if (entry.standing === 'NOT CHECKED') summary.notCheckedRules += 1;
    else summary.advisoryRules += 1;
    summary.pendingAdjudication += entry.pendingAdjudication;
    summary.blockedJudgments += entry.blockedJudgments;
  }
  return {
    status: computeRollupStatus(ruleList, opts), reasonCode: ruleList.length === 0 ? 'NO_RECORDS' : null,
    thresholds, unparsedFiles: opts.unparsedFiles, rules, ruleList, summary,
  };
}

module.exports = { ALLOWED_VERDICTS, adjudicateFindingJudgments, computeWilsonLowerBound, rollupRuleStandingFromJudgments };
