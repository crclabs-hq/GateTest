'use strict';

/**
 * fp-candidates: rules whose findings are mostly suppressed, from the
 * `finding_outcomes` table of the finding-outcome flywheel (ADR-036; migration
 * 0012). This probe only READS that table and applies one threshold; the
 * labelling logic lives in src/core/finding-outcomes.js and is not copied here.
 *
 * A rule with at least 20 outcomes of which 0.5 or more are `suppressed` or
 * `reported_fp` is a false-positive candidate: P2, evidence for the builder, not
 * a block (Doctrine #16: standing changes only through the corpus). The table
 * not existing yet (the flywheel not deployed) is not_checked, never ok.
 */

const { ok, breach, notChecked } = require('../lib');

const ID = 'fp-candidates';
const MIN_OUTCOMES = 20;
const MIN_RATE = 0.5;

const EXISTS_SQL = `SELECT to_regclass('public.finding_outcomes') AS rel`;
const SQL = `
  SELECT rule,
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE state IN ('suppressed', 'reported_fp'))::int AS suppressed
  FROM finding_outcomes
  GROUP BY rule
  HAVING COUNT(*) >= $1::int`;

async function run(ctx) {
  let rows;
  try {
    const rel = (await ctx.sql(EXISTS_SQL, []))[0];
    if (!rel || !rel.rel) return notChecked(ID, 'finding_outcomes table does not exist (the outcome flywheel, ADR-036, is not deployed here)');
    rows = await ctx.sql(SQL, [MIN_OUTCOMES]);
  } catch (err) {
    return notChecked(ID, `finding_outcomes unreadable: ${err.message}`.slice(0, 200));
  }
  const breaches = [];
  for (const r of rows) {
    const total = Number(r.total) || 0;
    const sup = Number(r.suppressed) || 0;
    if (total >= MIN_OUTCOMES && sup / total >= MIN_RATE) {
      breaches.push({
        key: `rule:${r.rule}`, severity: 'P2',
        summary: `rule ${r.rule}: ${sup} of ${total} outcomes suppressed or reported as false positives`,
        evidence: { rule: r.rule, total, suppressed: sup, rate: Math.round((sup / total) * 100) / 100 },
      });
    }
  }
  const threshold = { minOutcomes: MIN_OUTCOMES, minRate: MIN_RATE };
  const value = { rulesConsidered: rows.length };
  return breaches.length ? breach(ID, breaches, { value, threshold }) : ok(ID, { value, threshold });
}

module.exports = { id: ID, area: 'precision', run, MIN_OUTCOMES, MIN_RATE };
