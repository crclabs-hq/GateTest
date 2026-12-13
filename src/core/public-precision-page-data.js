'use strict';

const { MIN_JUDGED, PROVEN_BOUND } = require('./rule-standing');
const answerKeyRecall = require('./answer-key-recall-data');

const STANDING_MAP = Object.freeze({
  proven: 'blocking',
  blocking: 'blocking',
  warning: 'advisory',
  advisory: 'advisory',
  provisional: 'advisory',
  unproven: 'NOT CHECKED',
  not_checked: 'NOT CHECKED',
  'not-checked': 'NOT CHECKED',
  'not checked': 'NOT CHECKED',
});

const STANDING_RANK = Object.freeze({ blocking: 0, advisory: 1, 'NOT CHECKED': 2 });

const DEFAULT_METHOD_NOTE =
  `Blocking standing requires at least ${MIN_JUDGED} human-judged findings on real third-party repositories, ` +
  `a control pair, and a 95% Clopper-Pearson / score-interval lower bound >= ${PROVEN_BOUND}. ` +
  'Synthetic trials never grant blocking standing; unproven rules run report-only or NOT CHECKED.';

const ZERO_NOISE_CLAIM_RE =
  /\b(?:0(?:\.0+)?\s*%\s*(?:noise|false\s+positives?|fp)|zero\s+(?:noise|false\s+positives?)|0\s+false\s+positives?|no\s+false\s+positives?)\b/i;

const round4 = (x) => (x === null ? null : Math.round(x * 10000) / 10000);
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isNonNegInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isUnitNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

const emptySummary = () => ({
  totalRules: 0,
  provenBlockingCount: 0,
  advisoryCount: 0,
  belowBarNotCheckedCount: 0,
  totalJudged: 0,
  totalTp: 0,
  totalFp: 0,
  overallPrecision: null,
});

function resolveStanding(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  return hasOwn(STANDING_MAP, key) ? STANDING_MAP[key] : null;
}

function extractLastJudgedAt(rule) {
  if (typeof rule.lastJudgedAt === 'string' && rule.lastJudgedAt.trim()) return rule.lastJudgedAt.trim();
  if (!Array.isArray(rule.judged) || rule.judged.length === 0) return null;
  let latest = null;
  for (const item of rule.judged) {
    if (!isPlainObject(item)) continue;
    const rawDate = typeof item.judgedOn === 'string' ? item.judgedOn : item.judgedAt;
    if (typeof rawDate === 'string' && rawDate.trim()) {
      const trimmed = rawDate.trim();
      if (latest === null || trimmed > latest) latest = trimmed;
    }
  }
  return latest;
}

function normalizeRuleRow(raw) {
  if (!isPlainObject(raw)) return { ok: false, reason: 'Rule entry must be an object.' };
  if (typeof raw.ruleId !== 'string' || !raw.ruleId.trim()) return { ok: false, reason: 'Rule entry is missing a valid ruleId.' };
  const standing = resolveStanding(raw.standing);
  if (!standing) return { ok: false, reason: `Rule "${raw.ruleId}" has unrecognized standing.` };
  const tp = raw.tp === undefined ? 0 : raw.tp;
  const fp = raw.fp === undefined ? 0 : raw.fp;
  const judged = raw.n !== undefined ? raw.n : (typeof raw.judged === 'number' ? raw.judged : tp + fp);
  if (!isNonNegInt(tp) || !isNonNegInt(fp) || !isNonNegInt(judged) || judged !== tp + fp) {
    return { ok: false, reason: `Rule "${raw.ruleId}" has inconsistent tp/fp/judged counts.` };
  }
  const rawBound = raw.lowerBound !== undefined ? raw.lowerBound : (raw.lowerBound95 !== undefined ? raw.lowerBound95 : null);
  if (judged === 0 && rawBound !== null) return { ok: false, reason: `Rule "${raw.ruleId}" has a lower bound despite zero judged findings.` };
  if (judged > 0 && !isUnitNumber(rawBound)) return { ok: false, reason: `Rule "${raw.ruleId}" has a missing or invalid lower bound.` };
  return {
    ok: true,
    row: {
      ruleId: raw.ruleId.trim(),
      standing,
      judged,
      tp,
      fp,
      precision: judged > 0 ? round4(tp / judged) : null,
      lowerBound95: rawBound === null ? null : round4(rawBound),
      lastJudgedAt: extractLastJudgedAt(raw),
    },
  };
}

function compareRuleRows(a, b) {
  const rankDiff = STANDING_RANK[a.standing] - STANDING_RANK[b.standing];
  if (rankDiff !== 0) return rankDiff;
  if (b.judged !== a.judged) return b.judged - a.judged;
  return a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0;
}

function buildSummary(rows) {
  const summary = emptySummary();
  summary.totalRules = rows.length;
  for (const row of rows) {
    if (row.standing === 'blocking') summary.provenBlockingCount += 1;
    else if (row.standing === 'advisory') summary.advisoryCount += 1;
    else summary.belowBarNotCheckedCount += 1;
    summary.totalJudged += row.judged;
    summary.totalTp += row.tp;
    summary.totalFp += row.fp;
  }
  summary.overallPrecision = summary.totalJudged > 0 ? round4(summary.totalTp / summary.totalJudged) : null;
  return summary;
}

const notCheckedResult = (reason, generatedAt, methodNote) => ({
  status: 'NOT CHECKED',
  reason,
  generatedAt,
  methodNote,
  summary: emptySummary(),
  rules: [],
});

function buildPublicPrecisionPageData(standingLedger, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const methodNote = typeof opts.methodNote === 'string' && opts.methodNote.trim() ? opts.methodNote.trim() : DEFAULT_METHOD_NOTE;
  const ledgerDate = isPlainObject(standingLedger) && typeof standingLedger.sourceGeneratedAt === 'string' && standingLedger.sourceGeneratedAt.trim()
    ? standingLedger.sourceGeneratedAt.trim()
    : new Date().toISOString();
  const generatedAt = typeof opts.generatedAt === 'string' && opts.generatedAt.trim() ? opts.generatedAt.trim() : ledgerDate;

  if (!isPlainObject(standingLedger) || !Array.isArray(standingLedger.rules)) {
    return notCheckedResult('Standing ledger is missing or corrupt.', generatedAt, methodNote);
  }
  if (standingLedger.rules.length === 0) {
    return notCheckedResult('Standing ledger contains no rules.', generatedAt, methodNote);
  }
  const rows = [];
  const seenIds = new Set();
  for (const rawRule of standingLedger.rules) {
    const normalized = normalizeRuleRow(rawRule);
    if (!normalized.ok) return notCheckedResult(normalized.reason, generatedAt, methodNote);
    if (seenIds.has(normalized.row.ruleId)) {
      return notCheckedResult(`Duplicate ruleId "${normalized.row.ruleId}" in standing ledger.`, generatedAt, methodNote);
    }
    seenIds.add(normalized.row.ruleId);
    rows.push(normalized.row);
  }
  rows.sort(compareRuleRows);
  return { status: 'PASSED', generatedAt, methodNote, summary: buildSummary(rows), rules: rows };
}

function collectClaimTexts(pageData) {
  const texts = [];
  const add = (val) => {
    if (typeof val === 'string' && val.trim()) texts.push(val);
    else if (Array.isArray(val)) val.forEach((v) => { if (typeof v === 'string' && v.trim()) texts.push(v); });
  };
  for (const k of ['headline', 'subtitle', 'banner', 'claim', 'claims', 'summaryText', 'methodNote']) add(pageData[k]);
  if (isPlainObject(pageData.summary)) {
    for (const k of ['headline', 'claim', 'noiseClaim', 'note']) add(pageData.summary[k]);
  }
  return texts;
}

function auditRuleRows(rules, violations) {
  let blockingCount = 0;
  let totalJudged = 0;
  let totalFp = 0;
  for (const row of rules) {
    if (!isPlainObject(row) || typeof row.ruleId !== 'string' || !row.ruleId.trim()) {
      violations.push({ code: 'INVALID_RULE_ROW', message: 'Every published rule row must be an object with a non-empty ruleId.' });
      continue;
    }
    const judged = isNonNegInt(row.judged) ? row.judged : null;
    if (judged !== null) totalJudged += judged;
    if (isNonNegInt(row.fp)) totalFp += row.fp;
    const hasBound = hasOwn(row, 'lowerBound95') && row.lowerBound95 !== undefined;
    if (!hasBound || (judged !== null && judged > 0 && !isUnitNumber(row.lowerBound95))) {
      violations.push({ code: 'MISSING_LOWER_BOUND_95', ruleId: row.ruleId, message: `Rule "${row.ruleId}" omits a valid lowerBound95.` });
    } else if (judged === 0 && row.lowerBound95 !== null) {
      violations.push({ code: 'FABRICATED_LOWER_BOUND_95', ruleId: row.ruleId, message: `Rule "${row.ruleId}" reports lowerBound95 without judged findings.` });
    }
    if (judged === 0 && row.precision !== null && row.precision !== undefined) {
      violations.push({ code: 'FABRICATED_PRECISION_WITHOUT_EVIDENCE', ruleId: row.ruleId, message: `Rule "${row.ruleId}" reports precision with zero judged findings.` });
    }
    if (row.standing === 'blocking' || row.standing === 'proven') {
      blockingCount += 1;
      if (!isUnitNumber(row.lowerBound95) || row.lowerBound95 < PROVEN_BOUND) {
        violations.push({ code: 'BLOCKING_BELOW_LOWER_BOUND', ruleId: row.ruleId, lowerBound95: row.lowerBound95 ?? null, required: PROVEN_BOUND, message: `Rule "${row.ruleId}" claims blocking standing with lowerBound95 below ${PROVEN_BOUND}.` });
      }
      if (judged === null || judged < MIN_JUDGED) {
        violations.push({ code: 'BLOCKING_BELOW_MIN_JUDGED', ruleId: row.ruleId, judged, required: MIN_JUDGED, message: `Rule "${row.ruleId}" claims blocking standing with fewer than ${MIN_JUDGED} judged findings.` });
      }
    }
  }
  return { blockingCount, totalJudged, totalFp };
}

function auditSummaryAndClaims(pageData, summary, actual, violations) {
  if (summary && Array.isArray(pageData.rules)) {
    if (summary.totalRules !== undefined && summary.totalRules !== pageData.rules.length) {
      violations.push({ code: 'SUMMARY_RULES_MISMATCH', message: 'summary.totalRules does not match published rules length.' });
    }
    if (isNonNegInt(summary.provenBlockingCount) && summary.provenBlockingCount !== actual.blockingCount) {
      violations.push({ code: 'SUMMARY_RULES_MISMATCH', message: 'summary.provenBlockingCount does not match blocking rule rows.' });
    }
    if (isNonNegInt(summary.totalJudged) && summary.totalJudged !== actual.totalJudged) {
      violations.push({ code: 'SUMMARY_RULES_MISMATCH', message: 'summary.totalJudged does not match sum of rule judged counts.' });
    }
    if (summary.totalFp !== undefined && isNonNegInt(summary.totalFp) && summary.totalFp !== actual.totalFp) {
      violations.push({ code: 'SUMMARY_RULES_MISMATCH', message: 'summary.totalFp does not match sum of rule false positives.' });
    }
  }
  if (!collectClaimTexts(pageData).some((text) => ZERO_NOISE_CLAIM_RE.test(text))) return;
  const totalJudged = summary && isNonNegInt(summary.totalJudged) ? summary.totalJudged : 0;
  const blockingCount = summary && isNonNegInt(summary.provenBlockingCount) ? summary.provenBlockingCount : 0;
  const totalFp = summary && isNonNegInt(summary.totalFp) ? summary.totalFp : 0;
  if (totalJudged === 0 || blockingCount === 0) {
    violations.push({ code: 'DEAF_SCANNER_ZERO_NOISE_CLAIM', message: 'Cannot claim 0% noise or 0 false positives while totalJudged === 0 or provenBlockingCount === 0.' });
  } else if (totalFp > 0) {
    violations.push({ code: 'CONTRADICTED_ZERO_NOISE_CLAIM', message: `Cannot claim 0% noise or 0 false positives while totalFp is ${totalFp}.` });
  }
}

function auditPublicPrecisionHonesty(pageData) {
  if (!isPlainObject(pageData)) {
    return { status: 'NOT CHECKED', violations: [{ code: 'MISSING_PAGE_DATA', message: 'Public precision page data is missing or invalid.' }] };
  }
  if (pageData.status === 'NOT CHECKED') {
    return { status: 'NOT CHECKED', violations: [{ code: 'UPSTREAM_NOT_CHECKED', message: pageData.reason || 'Precision ledger was not checked; cannot certify public precision claims.' }] };
  }
  const violations = [];
  if (typeof pageData.methodNote !== 'string' || pageData.methodNote.trim().length < 20) {
    violations.push({ code: 'MISSING_METHOD_NOTE', message: 'Published precision data must include an explicit statistical methodNote.' });
  }
  const summary = isPlainObject(pageData.summary) ? pageData.summary : null;
  if (!summary) {
    violations.push({ code: 'MISSING_SUMMARY', message: 'Published precision data must include a summary object.' });
  } else {
    if (!isNonNegInt(summary.totalJudged)) violations.push({ code: 'MISSING_TOTAL_JUDGED', message: 'summary.totalJudged must be a non-negative integer.' });
    if (!isNonNegInt(summary.provenBlockingCount)) violations.push({ code: 'MISSING_PROVEN_BLOCKING_COUNT', message: 'summary.provenBlockingCount must be a non-negative integer.' });
    if (summary.totalJudged === 0 && summary.overallPrecision !== null && summary.overallPrecision !== undefined) {
      violations.push({ code: 'FABRICATED_PRECISION_WITHOUT_EVIDENCE', message: 'summary.overallPrecision must be null when totalJudged is 0.' });
    }
  }
  const actual = Array.isArray(pageData.rules) ? auditRuleRows(pageData.rules, violations) : null;
  if (!actual) violations.push({ code: 'MISSING_RULES', message: 'Published precision data must include a rules array.' });
  auditSummaryAndClaims(pageData, summary, actual, violations);
  return { status: violations.length > 0 ? 'BLOCKED' : 'PASSED', violations };
}

module.exports = { DEFAULT_METHOD_NOTE, buildPublicPrecisionPageData, auditPublicPrecisionHonesty, ...answerKeyRecall };
