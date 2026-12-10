'use strict';
/**
 * `gatetest --standing`: the read-only listing of rule standings (ADR-021
 * Stage 0). Reads the ledger through src/core/rule-standing.js and prints
 * the counts and, per standing, its rules. It labels; it never changes what
 * blocks. "unproven" is "not yet proven", never "failing".
 */

const { loadLedger, countStandings, actionableSummary, standingFor, MIN_JUDGED, PROVEN_BOUND } = require('./rule-standing');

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

/**
 * GT-C.13: the one-line precision claim for a finding's rule, read from the
 * rule-standing stamp (the Wilson/reconciled lower bound computed in
 * rule-standing.js; never recomputed here). A rule with no judged data says
 * "not measured", never a made-up number.
 * @param {{standing?:object|null, rule?:string, module?:string}} finding
 * @param {{ledger?:object}} [opts]
 * @returns {{measured:boolean, bound:number|null, judged:number, label:string}}
 */
function precisionOf(finding, opts = {}) {
  const f = finding || {};
  let stamp = f.standing && typeof f.standing === 'object' ? f.standing : null;
  if (!stamp && f.rule) stamp = standingFor(f.rule, f.module, opts.ledger ? { ledger: opts.ledger } : {});
  const n = stamp && Number.isFinite(stamp.n) ? stamp.n : 0;
  const bound = stamp && typeof stamp.bound === 'number' && Number.isFinite(stamp.bound) ? stamp.bound : null;
  if (n <= 0 || bound === null) return { measured: false, bound: null, judged: 0, label: 'precision: not measured' };
  return { measured: true, bound, judged: n, label: `precision \u2265 ${bound.toFixed(2)} (n=${n} judged)` };
}

module.exports = { standingLines, printStanding, precisionOf };
