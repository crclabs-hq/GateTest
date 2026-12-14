'use strict';
/**
 * Website-side bridge to the single canonical precision page view-model builder
 * and honesty auditor in `src/core/public-precision-page-data.js` (GT-F.323, Doctrine §4).
 */

const {
  DEFAULT_METHOD_NOTE, buildPublicPrecisionPageData, auditPublicPrecisionHonesty,
  ANSWER_KEY_METHOD_NOTE, buildAnswerKeyRecallData, loadAnswerKeyRecall, auditAnswerKeyRecallHonesty, resolveAnswerKeyRecall,
} = require('../../../src/core/public-precision-page-data');

/**
 * @typedef {{
 *   totalRules: number,
 *   provenBlockingCount: number,
 *   advisoryCount: number,
 *   belowBarNotCheckedCount: number,
 *   totalJudged: number,
 *   totalTp: number,
 *   totalFp: number,
 *   overallPrecision: number | null,
 * }} StandingCounts
 * @typedef {{
 *   verified: boolean,
 *   status: 'PASSED' | 'BLOCKED' | 'NOT CHECKED',
 *   generatedDate: string | null,
 *   methodNote: string,
 *   counts: StandingCounts | null,
 *   data: ReturnType<typeof buildPublicPrecisionPageData>,
 *   audit: ReturnType<typeof auditPublicPrecisionHonesty>,
 * }} PrecisionStandingView
 */

/**
 * Resolve verified public rule-standing precision data from either an embedded
 * `precision.json` standing payload or the generated `rule-standing.json`
 * ledger, always audited via `auditPublicPrecisionHonesty`.
 * @param {Record<string, unknown> | null | undefined} precisionDoc
 * @param {Record<string, unknown> | null | undefined} ruleStandingLedger
 * @returns {PrecisionStandingView}
 */
function resolvePrecisionStanding(precisionDoc, ruleStandingLedger) {
  const embedded = precisionDoc && typeof precisionDoc === 'object' ? precisionDoc.standing : null;
  const data = embedded && typeof embedded === 'object' && Array.isArray(embedded.rules)
    ? embedded
    : buildPublicPrecisionPageData(ruleStandingLedger);
  const audit = auditPublicPrecisionHonesty(data);
  const s = data && data.summary ? data.summary : null;
  return {
    verified: data.status === 'PASSED' && audit.status === 'PASSED',
    status: audit.status,
    generatedDate: typeof data.generatedAt === 'string' ? data.generatedAt.slice(0, 10) : null,
    methodNote: typeof data.methodNote === 'string' ? data.methodNote : DEFAULT_METHOD_NOTE,
    counts: s
      ? {
        totalRules: s.totalRules,
        provenBlockingCount: s.provenBlockingCount,
        advisoryCount: s.advisoryCount,
        belowBarNotCheckedCount: s.belowBarNotCheckedCount,
        totalJudged: s.totalJudged,
        totalTp: s.totalTp,
        totalFp: s.totalFp,
        overallPrecision: s.overallPrecision,
      }
      : null,
    data,
    audit,
  };
}

module.exports = {
  DEFAULT_METHOD_NOTE, buildPublicPrecisionPageData, auditPublicPrecisionHonesty, resolvePrecisionStanding,
  ANSWER_KEY_METHOD_NOTE, buildAnswerKeyRecallData, loadAnswerKeyRecall, auditAnswerKeyRecallHonesty, resolveAnswerKeyRecall,
};
