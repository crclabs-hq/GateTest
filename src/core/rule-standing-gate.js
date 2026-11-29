'use strict';

/**
 * The one answer to "may this finding block?" for packs and certifiers.
 *
 * True only when the measured ledger (website/app/data/rule-standing.json, via
 * rule-standing.js) gives the rule blocking standing: proven, with a control
 * pair, and a judged precision lower bound at or above PROVEN_BOUND. A pack's or
 * certifier's own declaration never counts (Doctrine 16), and a missing ledger
 * is not a grant. Kept in its own file so callers do not widen rule-standing.js.
 */
const { standingFor, PROVEN_BOUND } = require('./rule-standing');

function hasBlockingStanding(ruleId, module, opts = {}) {
  const stamp = standingFor(ruleId, module, opts);
  return Boolean(stamp && stamp.state === 'proven' && stamp.controlPair === true
    && stamp.bound !== null && stamp.bound >= PROVEN_BOUND);
}

module.exports = { hasBlockingStanding };
