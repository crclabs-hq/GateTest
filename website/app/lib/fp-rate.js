/**
 * Rolling false-positive rate — per repository, from data the pipeline
 * already writes (no new collection, no new consent surface):
 *
 *   scan_queue        — done rows carry result_json.findings[] with each
 *                       finding's module + rule (repo-attributed, unlike
 *                       the anonymized telemetry, which deliberately has
 *                       no repo identity and so can never answer this)
 *   rule_suppressions — the dismissal ledger written when a reviewer
 *                       replies `@gatetest ignore <rule>` on a PR
 *
 * Definition: a finding counts as DISMISSED when a suppression recorded
 * for its repository matches its module:rule under the .gatetestignore
 * grammar (`module`, `module:rule`, `*:rule`, each optionally `@glob` —
 * the glob narrows by path, which per-rule aggregates cannot honour, so
 * a scoped suppression still marks the rule dismissed and the output
 * says so per rule). A suppression is a standing human judgment, so it
 * applies to the whole window, not just findings after its timestamp.
 *
 * rate_pct = dismissed findings / findings with rule detail, over the
 * window. Three-state (Doctrine #1): no completed scans → not_checked;
 * scans whose result_json carries no findings[] (rows from before the
 * engine exported ranked findings) are counted and excluded, and when
 * EVERY row lacks detail the answer is not_checked, never 0%.
 *
 * KNOWN BLIND SPOT, stated in the output: the ledger records only
 * suppressions made through the PR-reply command; a .gatetestignore line
 * committed by hand never reaches rule_suppressions.
 *
 * sql is injected (tagged template) — unit-testable with a fake.
 */

'use strict';

/** Window bounds mirror launch-metrics: 1–90 days, default 30. */
const DEFAULT_WINDOW_DAYS = 30;
const MAX_WINDOW_DAYS = 90;

const LEDGER_CAVEAT =
  'dismissals ledger covers @gatetest ignore replies only; hand-edited .gatetestignore lines are not counted';

/**
 * Does one suppression token match a finding's module:rule?
 * Grammar (src/core/ignore-file.js): `module` | `module:rule` | `*:rule`,
 * optionally `@glob`. Path scopes cannot be honoured on aggregates, so a
 * scoped token still matches (callers see `scoped: true` per rule).
 */
function suppressionMatches(token, module, rule) {
  if (typeof token !== 'string' || token.length === 0) return false;
  const bare = token.split('@')[0].trim();
  if (bare.length === 0) return false;
  const sep = bare.indexOf(':');
  if (sep === -1) return bare === module;
  const tokMod = bare.slice(0, sep);
  const tokRule = bare.slice(sep + 1);
  return (tokMod === '*' || tokMod === module) && tokRule === rule;
}

function windowDaysFrom(days) {
  return Math.max(1, Math.min(MAX_WINDOW_DAYS, Number(days) || DEFAULT_WINDOW_DAYS));
}

/** Per-rule finding counts from done scans in the window, repo-filtered. */
async function firedRules(sql, { repository, windowDays }) {
  return sql`
    SELECT q.repository,
           f->>'module' AS module,
           f->>'rule' AS rule,
           COUNT(*)::int AS findings
    FROM scan_queue q, jsonb_array_elements(q.result_json->'findings') f
    WHERE q.status = 'done'
      AND q.completed_at > NOW() - (${windowDays} || ' days')::interval
      AND (${repository}::text IS NULL OR q.repository = ${repository})
    GROUP BY 1, 2, 3
    ORDER BY findings DESC`;
}

/** Done-scan counts, split by whether result_json carries findings[]. */
async function scanCounts(sql, { repository, windowDays }) {
  const rows = await sql`
    SELECT COUNT(*)::int AS done,
           COUNT(*) FILTER (WHERE jsonb_typeof(result_json->'findings') = 'array')::int AS with_detail
    FROM scan_queue
    WHERE status = 'done'
      AND completed_at > NOW() - (${windowDays} || ' days')::interval
      AND (${repository}::text IS NULL OR repository = ${repository})`;
  const r = Array.isArray(rows) && rows[0] ? rows[0] : {};
  const done = r.done || 0;
  const withDetail = r.with_detail || 0;
  return { done, withDetail, withoutDetail: done - withDetail };
}

/** Standing suppressions per repository (the whole ledger, not windowed). */
async function suppressionLedger(sql, { repository }) {
  return sql`
    SELECT repository, rule AS token, MIN(created_at) AS first_suppressed_at
    FROM rule_suppressions
    WHERE (${repository}::text IS NULL OR repository = ${repository})
    GROUP BY 1, 2`;
}

/**
 * The rolling rate. Returns three-state, never throws:
 *   { status: 'measured', windowDays, repository, scans, findings,
 *     ratePct, byRule, caveat }
 *   { status: 'not_checked', reason, ... }
 *
 * @param {Function} sql   tagged template
 * @param {object} [opts]  { repository?: 'owner/repo'|null, days?: number }
 */
async function rollingFalsePositiveRate(sql, { repository = null, days } = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new Error('rollingFalsePositiveRate: sql tagged-template is required');
  }
  const windowDays = windowDaysFrom(days);
  const base = { windowDays, repository, caveat: LEDGER_CAVEAT };

  let scans;
  let fired;
  let ledger;
  try {
    scans = await scanCounts(sql, { repository, windowDays });
    fired = await firedRules(sql, { repository, windowDays });
    ledger = await suppressionLedger(sql, { repository });
  } catch (err) {
    return {
      ...base,
      status: 'not_checked',
      reason: `could not read the pipeline tables: ${err && err.message ? err.message : err}`,
    };
  }

  if (scans.done === 0) {
    return { ...base, status: 'not_checked', reason: 'no completed scans in the window', scans };
  }
  if (scans.withDetail === 0) {
    return {
      ...base,
      status: 'not_checked',
      reason: 'completed scans in the window carry no per-finding detail (rows predate ranked findings)',
      scans,
    };
  }

  const suppressions = (Array.isArray(ledger) ? ledger : []).map((s) => ({
    repository: s.repository,
    token: String(s.token || ''),
    firstSuppressedAt:
      s.first_suppressed_at instanceof Date
        ? s.first_suppressed_at.toISOString()
        : s.first_suppressed_at || null,
  }));

  let total = 0;
  let dismissed = 0;
  const byRule = [];
  for (const r of Array.isArray(fired) ? fired : []) {
    const n = r.findings || 0;
    total += n;
    const match = suppressions.find(
      (s) => s.repository === r.repository && suppressionMatches(s.token, r.module, r.rule),
    );
    if (match) dismissed += n;
    byRule.push({
      repository: r.repository,
      module: r.module,
      rule: r.rule,
      findings: n,
      dismissed: Boolean(match),
      ...(match
        ? {
            suppressedBy: match.token,
            scoped: match.token.includes('@'),
            firstSuppressedAt: match.firstSuppressedAt,
          }
        : {}),
    });
  }

  return {
    ...base,
    status: 'measured',
    scans,
    findings: { total, dismissed },
    ratePct: total === 0 ? 0 : Math.round((dismissed / total) * 1000) / 10,
    byRule,
  };
}

module.exports = {
  rollingFalsePositiveRate,
  suppressionMatches,
  DEFAULT_WINDOW_DAYS,
};
