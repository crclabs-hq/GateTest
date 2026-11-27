'use strict';

/**
 * Sovereign Verified-Prover Policy Profile (`sovereign-policy.js`).
 *
 * Fail-closed blocking gate for Sovereign Enterprise Mode. A finding may block
 * ONLY when backed by:
 *   (a) `standing === 'proven'` in the rule-standing ledger (`rule-standing.json`),
 *   (b) a custom client AST/CFG invariant verified via `verifyInvariantPack()`, OR
 *   (c) an opted-in AST/CFG prover rule whose calibration passes:
 *       n >= 75 && fp / n < 0.05 && wilsonLowerBound(tp, n) >= 0.95 && controlPair === true.
 */

const {
  wilsonLowerBound,
  MIN_JUDGED,
  PROVEN_BOUND,
  WARNING_BOUND,
  standingFor,
} = require('./rule-standing');
const { ruleIdentity } = require('./rule-identity');
const { verifyInvariantPack } = require('./invariant-sdk');

const MIN_CALIBRATED_TRIALS = 75;
const MAX_SOVEREIGN_FP_RATE = 0.05;
const round4 = (x) => (x === null || x === undefined ? null : Math.round(x * 10000) / 10000);

function extractRuleId(finding) {
  if (!finding) return '';
  if (typeof finding === 'string') return finding;
  if (finding.ruleId) return String(finding.ruleId);
  if (finding.rule) return String(finding.rule);
  return finding.name ? ruleIdentity(finding) : '';
}

function findCalibrationRecord(calibration, ruleId) {
  if (!calibration || !ruleId) return null;
  if (calibration instanceof Map) return calibration.get(ruleId) || null;
  if (Array.isArray(calibration)) return calibration.find((r) => r && r.ruleId === ruleId) || null;
  if (calibration.syntheticControlSuite && Array.isArray(calibration.syntheticControlSuite.rules)) {
    return calibration.syntheticControlSuite.rules.find((r) => r && r.ruleId === ruleId) || null;
  }
  if (Array.isArray(calibration.rules)) return calibration.rules.find((r) => r && r.ruleId === ruleId) || null;
  return Object.prototype.hasOwnProperty.call(calibration, ruleId) ? calibration[ruleId] : null;
}

function evaluateCalibrationRecord(record) {
  if (!record || typeof record !== 'object') return { valid: false, lb: null, reason: 'no calibration record' };
  const tp = Number(record.tp);
  const fp = Number(record.fp);
  if (!Number.isFinite(tp) || !Number.isFinite(fp) || tp < 0 || fp < 0) {
    return { valid: false, lb: null, reason: 'invalid calibration counts' };
  }
  const computedN = tp + fp;
  const declaredN = record.n !== undefined ? Number(record.n) : computedN;
  if (!Number.isFinite(declaredN) || declaredN !== computedN || computedN <= 0) {
    return { valid: false, lb: null, reason: `trial count mismatch (n=${declaredN}, tp+fp=${computedN})` };
  }
  const lb = wilsonLowerBound(tp, computedN);
  const roundedLb = round4(lb);
  const fpRate = fp / computedN;

  if (record.controlPair !== true) {
    return { valid: false, lb: roundedLb, reason: 'missing verified positive/negative controlPair' };
  }
  if (computedN < MIN_CALIBRATED_TRIALS || computedN < MIN_JUDGED) {
    return { valid: false, lb: roundedLb, reason: `insufficient calibration trials (n=${computedN} < ${MIN_CALIBRATED_TRIALS})` };
  }
  if (fpRate >= MAX_SOVEREIGN_FP_RATE) {
    return { valid: false, lb: roundedLb, reason: `FP rate ${round4(fpRate)} meets/exceeds ${MAX_SOVEREIGN_FP_RATE} ceiling` };
  }
  if (lb === null || lb < PROVEN_BOUND) {
    return { valid: false, lb: roundedLb, reason: `precision lower bound ${roundedLb} < ${PROVEN_BOUND}` };
  }
  if (record.wilsonLowerBound !== undefined && record.wilsonLowerBound !== null && Number(record.wilsonLowerBound) < PROVEN_BOUND) {
    return { valid: false, lb: roundedLb, reason: `reported lower bound ${record.wilsonLowerBound} < ${PROVEN_BOUND}` };
  }
  return { valid: true, lb: roundedLb, tp, fp, n: computedN, fpRate: round4(fpRate) };
}

function resolveCustomInvariantStatus(customInvariants, ruleId) {
  if (!customInvariants || !ruleId) return null;
  const items = Array.isArray(customInvariants) ? customInvariants : [customInvariants];
  let sawUnproven = null;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const verification = Array.isArray(item.rules)
      ? verifyInvariantPack(item)
      : (Array.isArray(item.verified) ? item : (item.verification && Array.isArray(item.verification.verified) ? item.verification : null));
    if (!verification) continue;
    if (verification.verified.includes(ruleId)) {
      return { status: 'verified', packName: verification.packName || 'custom-invariants' };
    }
    const fail = (verification.unproven || []).find((u) => u && u.id === ruleId);
    if (fail) sawUnproven = fail.reason || 'failed control-pair verification';
  }
  return sawUnproven ? { status: 'unproven', reason: sawUnproven } : null;
}

function isProverOptedIn(ruleId, options) {
  const policy = options.sovereignPolicy || {};
  const allowlist = policy.verifiedProvers;
  if (allowlist instanceof Set) return allowlist.has(ruleId);
  if (Array.isArray(allowlist)) return allowlist.includes(ruleId);
  return options.allowVerifiedProvers === true || policy.allowVerifiedProvers === true;
}

/**
 * Evaluate the Sovereign blocking policy decision for a single finding.
 * @returns {{ effect: 'block'|'warn'|'not-checked', basis: 'ledger-proven'|'calibration-verified-prover'|'custom-invariant-verified'|'unproven-downgraded', wilsonLowerBound: number|null, reason: string }}
 */
function evaluateSovereignPolicyDecision(finding, options = {}) {
  const ruleId = extractRuleId(finding);
  const moduleName = (finding && typeof finding === 'object' && finding.module) || null;
  if (!ruleId) {
    return { effect: 'not-checked', basis: 'unproven-downgraded', wilsonLowerBound: null, reason: 'finding has no stable rule identifier' };
  }

  // (a) Rule-standing ledger proven standing
  const stamp = standingFor(ruleId, moduleName, { ledger: options.ledger, ledgerPath: options.ledgerPath });
  if (stamp && stamp.state === 'proven' && stamp.controlPair === true && stamp.bound !== null && stamp.bound >= PROVEN_BOUND) {
    return { effect: 'block', basis: 'ledger-proven', wilsonLowerBound: stamp.bound, reason: `rule "${ruleId}" is proven in rule-standing ledger (${stamp.reason})` };
  }

  // (b) Custom client AST/CFG invariant verified via verifyInvariantPack()
  const custom = resolveCustomInvariantStatus(options.customInvariants, ruleId);
  if (custom && custom.status === 'verified') {
    return { effect: 'block', basis: 'custom-invariant-verified', wilsonLowerBound: null, reason: `custom AST/CFG invariant "${ruleId}" verified in pack "${custom.packName}"` };
  }
  if (custom && custom.status === 'unproven') {
    return { effect: 'warn', basis: 'unproven-downgraded', wilsonLowerBound: null, reason: `custom invariant "${ruleId}" refused blocking: ${custom.reason}` };
  }

  // (c) Calibration-verified AST/CFG prover (fail-closed)
  const calRecord = findCalibrationRecord(options.calibration, ruleId);
  if (calRecord) {
    const check = evaluateCalibrationRecord(calRecord);
    if (check.valid && isProverOptedIn(ruleId, options)) {
      return {
        effect: 'block',
        basis: 'calibration-verified-prover',
        wilsonLowerBound: check.lb,
        reason: `AST/CFG prover "${ruleId}" verified by calibration (tp=${check.tp}/${check.n}, fp=${check.fp}, bound=${check.lb} >= ${PROVEN_BOUND})`,
      };
    }
    if (!check.valid) {
      const denom = Number(calRecord.tp) + Number(calRecord.fp);
      const warnOk = calRecord.controlPair === true && check.lb !== null && check.lb >= WARNING_BOUND && denom > 0 && (Number(calRecord.fp) / denom) < MAX_SOVEREIGN_FP_RATE;
      return {
        effect: warnOk ? 'warn' : 'not-checked',
        basis: 'unproven-downgraded',
        wilsonLowerBound: check.lb,
        reason: `AST/CFG prover "${ruleId}" refused blocking: ${check.reason}`,
      };
    }
    return {
      effect: stamp && stamp.state === 'warning' ? 'warn' : 'not-checked',
      basis: 'unproven-downgraded',
      wilsonLowerBound: check.lb,
      reason: `AST/CFG prover "${ruleId}" is calibration-ready (bound=${check.lb}) but allowVerifiedProvers is disabled`,
    };
  }

  // (d) Unproven default — never block
  const isWarn = Boolean(stamp && stamp.state === 'warning');
  return {
    effect: isWarn ? 'warn' : 'not-checked',
    basis: 'unproven-downgraded',
    wilsonLowerBound: stamp ? stamp.bound : null,
    reason: `unproven rule "${ruleId}" downgraded to ${isWarn ? 'warning' : 'not-checked'} (${stamp ? stamp.reason : 'no ledger evidence'})`,
  };
}

module.exports = {
  MIN_CALIBRATED_TRIALS,
  MAX_SOVEREIGN_FP_RATE,
  evaluateCalibrationRecord,
  evaluateSovereignPolicyDecision,
};
