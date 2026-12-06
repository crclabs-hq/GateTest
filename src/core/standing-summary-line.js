'use strict';

/**
 * Rule-standing summary builder and honest CLI line formatter (GT-F.310 / KI 253).
 *
 * ONE definition (Doctrine 4) shared by the runner (`summary.standing`) and
 * terminal/compact reporters (`console-reporter`, `compact-reporter`). Never
 * silent about whether rule standing was enforced or skipped on the plain CLI
 * (Doctrine 6).
 */

const { isBlockingCheck } = require('./confidence');

/** Extract the standing state string (`'proven' | 'warning' | 'unproven'`) from a check. */
function standingStateOf(check) {
  const s = check && check.standing;
  if (!s || typeof s !== 'object') return null;
  const state = s.state || s.standing;
  return typeof state === 'string' && state ? state : null;
}

/** True when a check is a live blocking error whose rule standing is not `'proven'`. */
function isUnprovenBlockingCheck(check, opts = {}) {
  if (!check || check.blocking === false || check.foldedInto) return false;
  if (check.liveCredential === true) return false;
  if (!isBlockingCheck(check, opts.blockThreshold, opts.modelVerdictsBlock)) return false;
  const state = standingStateOf(check);
  return Boolean(state && state !== 'proven');
}

/**
 * Build the `summary.standing` object for a completed scan.
 *
 * @param {Array<{ checks?: Array<object> }>} results
 * @param {{ enforced?: boolean, blockThreshold?: number, modelVerdictsBlock?: boolean }} [opts]
 */
function buildStandingSummary(results, opts = {}) {
  const enforced = opts.enforced === true;
  const checks = (Array.isArray(results) ? results : [])
    .flatMap((r) => (r && Array.isArray(r.checks) ? r.checks : []));
  const liveEffects = checks.filter((c) => c && c.standingEffect && !c.suppressed);
  const byEffect = (pred) => liveEffects.filter(pred).length;
  const unprovenBlocking = checks.filter((c) => isUnprovenBlockingCheck(c, opts)).length;

  return {
    enforced,
    enforcedReason: enforced ? 'enforced' : 'not-enforced-plain-cli',
    ...(opts.hosted === true ? { hosted: true } : {}),
    ...(opts.ledgerStatus ? { ledgerStatus: opts.ledgerStatus } : {}),
    ...(opts.ledgerReason ? { ledgerReason: opts.ledgerReason } : {}),
    notBlockingWarning: byEffect((c) => c.standingEffect.effect === 'warn'),
    notChecked: byEffect((c) => c.standingEffect.effect === 'not-checked'),
    unprovenBlocking,
  };
}

/**
 * Format `summary.standing` into toned lines for console & compact reporters.
 *
 * - Enforced runs preserve the existing ADR-021 Stage 1 notices.
 * - Unenforced plain-CLI runs ALWAYS emit an explicit, unmistakable notice
 *   reporting whether any blocking findings came from unproven rules.
 *
 * @param {object|null|undefined} standing
 * @returns {Array<{ tone: 'yellow'|'dim', text: string }>}
 */
function formatStandingLines(standing) {
  if (!standing || typeof standing !== 'object' || typeof standing.enforced !== 'boolean') {
    return [];
  }
  if (standing.enforced === true) {
    const lines = [];
    if (standing.ledgerStatus === 'not-checked') {
      lines.push({
        tone: 'yellow',
        text: `Rule standing: NOT CHECKED (${standing.ledgerReason || 'ledger unavailable'}) — failing closed`,
      });
    }
    if (standing.notBlockingWarning > 0) {
      lines.push({
        tone: 'dim',
        text: `${standing.notBlockingWarning} finding(s) from unproven rules reported as warnings, not blocking (unproven — advisory until measured)`,
      });
    }
    if (standing.notChecked > 0) {
      lines.push({
        tone: 'dim',
        text: `${standing.notChecked} finding(s) from rules below the precision bar: not checked, not blocking`,
      });
    }
    return lines;
  }

  const count = Number(standing.unprovenBlocking) || 0;
  if (count > 0) {
    return [{
      tone: 'yellow',
      text: `Rule standing: NOT enforced (opted out) — ${count} blocking finding(s) from unproven rules; drop --no-enforce-standing and unset GATETEST_ENFORCE_STANDING=0 to gate by measured precision`,
    }];
  }
  return [{
    tone: 'dim',
    text: 'Rule standing: NOT enforced (opted out; drop --no-enforce-standing and unset GATETEST_ENFORCE_STANDING=0 to gate by measured precision)',
  }];
}

module.exports = {
  buildStandingSummary,
  formatStandingLines,
  isUnprovenBlockingCheck,
};
