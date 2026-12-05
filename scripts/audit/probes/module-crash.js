'use strict';

/**
 * module-crash: modules whose hosted result record reads `failed` with no finding
 * behind it, per module, in the last 24 hours. The runner records a crashed
 * module as failed with zero checks (src/core/runner.js, "a crash with no
 * findings is not a pass"); a failure that carries findings is a verdict, not a
 * crash. SELECT only over scan_queue.result_json.
 *
 * At least 10 runs of the module and a crash share of 0.2 or more is a P1.
 */

const { ok, breach, notChecked } = require('../lib');

const ID = 'module-crash';
const MIN_RUNS = 10;
const MIN_RATE = 0.2;

const SQL = `
  SELECT m->>'name' AS module,
         COUNT(*)::int AS runs,
         COUNT(*) FILTER (
           WHERE ((jsonb_typeof(m->'crashed') = 'string' AND m->>'crashed' <> '') OR m->'crashed' = 'true'::jsonb)
              OR (
                m->>'status' = 'failed'
                AND COALESCE(CASE WHEN jsonb_typeof(m->'issues') = 'number' THEN (m->>'issues')::int END, 0) = 0
                AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(m->'findings') = 'array' THEN m->'findings' END), 0) = 0
              )
              OR (
                m->>'status' = 'failed'
                AND COALESCE(CASE WHEN jsonb_typeof(m->'checks') = 'number' THEN (m->>'checks')::int END, -1) = 0
                AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(m->'findings') = 'array' THEN m->'findings' END), 0) = 0
              )
         )::int AS crashed
  FROM scan_queue q,
       jsonb_array_elements(CASE WHEN jsonb_typeof(q.result_json->'modules') = 'array' THEN q.result_json->'modules' ELSE '[]'::jsonb END) m
  WHERE q.created_at > NOW() - make_interval(hours => $1::int)
    AND q.status = 'done'
  GROUP BY 1`;

async function run(ctx) {
  let rows;
  try {
    rows = await ctx.sql(SQL, [24]);
  } catch (err) {
    return notChecked(ID, `result_json unreadable: ${err.message}`.slice(0, 200));
  }
  const breaches = [];
  for (const r of rows) {
    const runs = Number(r.runs) || 0;
    const crashed = Number(r.crashed) || 0;
    if (r.module && runs >= MIN_RUNS && crashed / runs >= MIN_RATE) {
      breaches.push({
        key: `module:${r.module}`, severity: 'P1',
        summary: `module ${r.module} crashed in ${crashed} of ${runs} scans in 24h`,
        evidence: { module: r.module, runs, crashed },
      });
    }
  }
  const threshold = { minRuns: MIN_RUNS, minRate: MIN_RATE };
  const value = { modulesSeen: rows.length };
  return breaches.length ? breach(ID, breaches, { value, threshold }) : ok(ID, { value, threshold });
}

module.exports = { id: ID, area: 'engine', run, MIN_RUNS, MIN_RATE };
