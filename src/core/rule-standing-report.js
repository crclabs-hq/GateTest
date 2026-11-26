'use strict';
/**
 * `gatetest --standing`: the read-only listing of rule standings (ADR-021
 * Stage 0). Reads the ledger through src/core/rule-standing.js and prints
 * the counts and, per standing, its rules. It labels; it never changes what
 * blocks. "unproven" is "not yet proven", never "failing".
 */

const { loadLedger, countStandings, actionableSummary, MIN_JUDGED, PROVEN_BOUND } = require('./rule-standing');

const ORDER = ['proven', 'warning', 'unproven'];

/** The lines to print for a loaded ledger. Pure. */
function standingLines(ledger) {
  const rules = ledger.rules || [];
  const c = countStandings(rules);
  const act = actionableSummary(ledger);
  const lines = [
    '',
    'GateTest rule standing (read-only; nothing here changes what blocks)',
    `  ${c.proven} proven, ${c.warning} warning, ${c.unproven} unproven of ${c.total} rules`,
    `  proven = at least ${MIN_JUDGED} judged findings, precision lower bound >= ${PROVEN_BOUND}, and a control pair`,
    '  warning = has a control pair, not yet enough judged evidence to prove it; unproven = not yet proven',
  ];
  if (act.n > 0) {
    const actPct = (act.actionableRate * 100).toFixed(1);
    const nonActPct = (act.nonActionableRate * 100).toFixed(1);
    lines.push(
      `  actionable precision (real-only, excluding acceptable): ${act.real}/${act.n} (${actPct}% actionable, ${nonActPct}% non-actionable: ${act.acceptable} acceptable + ${act.fp} false positive)`,
    );
  }
  lines.push('');
  for (const standing of ORDER) {
    const group = rules.filter((r) => r.standing === standing);
    lines.push(`${standing} (${group.length})`);
    for (const r of group) {
      const bound = r.lowerBound === null ? 'n/a' : r.lowerBound.toFixed(2);
      lines.push(`  ${r.ruleId}  judged ${r.n}, false positives ${r.fp}, lower bound ${bound}${r.controlPair ? ', control pair' : ''}`);
    }
    lines.push('');
  }
  return lines;
}

/**
 * @param {(line:string)=>void} out
 * @returns {number} exit code: 0 listed, 1 when the ledger could not be read (not checked)
 */
function printStanding(out, ledgerPath) {
  const loaded = loadLedger(ledgerPath);
  if (loaded.status !== 'ok') {
    out(`\nRule standing: not checked. ${loaded.reason}\n`);
    return 1;
  }
  for (const line of standingLines(loaded.ledger)) out(line);
  return 0;
}

module.exports = { standingLines, printStanding };
