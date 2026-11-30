'use strict';

// A roll-up is derived from other findings (a framework mapping, a trend, a board brief). It has no file
// and no line: pointing it at a path that is not in the repository sends a reader to nothing. It is
// reported at run level (`rollups`, SARIF run properties) and is never stronger than its inputs.
const isSoc2Framework = (fw) => Boolean(fw) && /^soc[\s_-]?2\b/i.test(String(fw.id || fw.name || ''));
// Product rule: no SOC 2 mapping in any tier. A pack that is not a SOC 2 pack never emits one.
const excludeSoc2 = (frameworks) => (Array.isArray(frameworks) ? frameworks.filter((fw) => !isSoc2Framework(fw)) : []);
const isBlockingInput = (f) => Boolean(f) && ((f.decision && f.decision.effect === 'block') || f.standing === 'blocking' || f.standing === 'BLOCKED');

/**
 * @param {object} fields ruleId, prover, basis, message, suggestion, extra
 * @param {object[]} inputs the findings this roll-up summarises
 * @returns {object|null} null when nothing underlies it (a roll-up of nothing is not a finding)
 */
function buildRollup(fields, inputs) {
  const list = Array.isArray(inputs) ? inputs.filter(Boolean) : [];
  if (list.length === 0) return null;
  const blocking = list.filter(isBlockingInput).length;
  const advisory = list.length - blocking;
  const derivedFrom = { total: list.length, blocking, advisory };
  return {
    ruleId: fields.ruleId, prover: fields.prover, rollup: true, standing: 'advisory', severity: 'warning',
    decision: { effect: 'warn', basis: fields.basis || 'rollup-advisory' },
    message: fields.message,
    suggestion: fields.suggestion || null, derivedFrom, ...(fields.extra || {}),
  };
}

// Roll-ups carry no location, so a sort never reads one.
const splitRollups = (items) => ({
  findings: (items || []).filter((f) => f && f.rollup !== true),
  rollups: (items || []).filter((f) => f && f.rollup === true),
});

module.exports = { isSoc2Framework, excludeSoc2, buildRollup, splitRollups };
