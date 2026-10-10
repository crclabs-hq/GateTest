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
 * for its repository matches its module + rule under the REAL
 * .gatetestignore grammar — matching is delegated to src/core/
 * ignore-file.js `parse()` (one definition, imported; Doctrine #4), so
 * it inherits case/separator normalization (`hardcoded-url` ≡
 * `hardcodedUrl`), multi-segment rule keys (`hardcodedUrl:localhost`
 * dismisses a stored rule `hardcoded-url:localhost`), `module:*`, and
 * the 2026-07-28 lesson that a PATH glob says nothing about a module's
 * accuracy and therefore never counts as a dismissal here. A token whose
 * `@glob` scope is its only reason to match still marks the rule
 * dismissed, reported `scoped: true`, because per-rule aggregates cannot
 * honour paths. A suppression is a standing human judgment, so it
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

const { parse: parseIgnore } = require('../../../src/core/ignore-file');

/** Window bounds mirror launch-metrics: 1–90 days, default 30. */
const DEFAULT_WINDOW_DAYS = 30;
const MAX_WINDOW_DAYS = 90;

const LEDGER_CAVEAT =
  'dismissals ledger covers @gatetest ignore replies only; hand-edited .gatetestignore lines are not counted';

/**
 * Does one stored suppression token dismiss a finding of this module +
 * rule? The token is matched by the real parser, probed WITHOUT a file —
 * so a path-glob token never matches (not an accuracy signal), and an
 * `@glob`-scoped module rule only matches once its scope is stripped,
 * which is reported as `scoped`.
 *
 * @returns {{ dismissed: boolean, scoped: boolean }}
 */
function tokenDismisses(token, module, ruleKey) {
  const text = typeof token === 'string' ? token : '';
  if (!text.trim()) return { dismissed: false, scoped: false };
  const probe = { module, ruleKey };
  if (parseIgnore(text).matchKind(probe) === 'moduleRule') {
    return { dismissed: true, scoped: false };
  }
  const at = text.indexOf('@');
  if (at > 0 && parseIgnore(text.slice(0, at)).matchKind(probe) === 'moduleRule') {
    return { dismissed: true, scoped: true };
  }
  return { dismissed: false, scoped: false };
}

function windowDaysFrom(days) {
  return Math.max(1, Math.min(MAX_WINDOW_DAYS, Number(days) || DEFAULT_WINDOW_DAYS));
}

/**
 * Per-rule finding counts from done scans in the window, repo-filtered.
 * The CASE guard keeps one malformed row (findings present but not an
 * array) from raising inside the set-returning function and collapsing
 * the whole metric — scanCounts classifies such a row as without-detail.
 */
async function firedRules(sql, { repository, windowDays }) {
  return sql`
    SELECT q.repository,
           f->>'module' AS module,
           f->>'rule' AS rule,
           COUNT(*)::int AS findings
    FROM scan_queue q,
         jsonb_array_elements(
           CASE WHEN jsonb_typeof(q.result_json->'findings') = 'array'
                THEN q.result_json->'findings' ELSE '[]'::jsonb END
         ) f
    WHERE q.status = 'done'
      AND q.completed_at > NOW() - (${windowDays} || ' days')::interval
      AND (${repository}::text IS NULL OR LOWER(q.repository) = LOWER(${repository}))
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
      AND (${repository}::text IS NULL OR LOWER(repository) = LOWER(${repository}))`;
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
    WHERE (${repository}::text IS NULL OR LOWER(repository) = LOWER(${repository}))
    GROUP BY 1, 2`;
}

function normalizeLedger(ledger) {
  return (Array.isArray(ledger) ? ledger : []).map((s) => ({
    repository: String(s.repository || '').toLowerCase(),
    token: String(s.token || ''),
    firstSuppressedAt:
      s.first_suppressed_at instanceof Date
        ? s.first_suppressed_at.toISOString()
        : s.first_suppressed_at || null,
  }));
}

/** Fold the fired rules against the ledger into totals + per-rule rows. */
function tallyDismissals(fired, suppressions) {
  let total = 0;
  let dismissed = 0;
  const byRule = [];
  for (const r of Array.isArray(fired) ? fired : []) {
    const n = r.findings || 0;
    total += n;
    const repoKey = String(r.repository || '').toLowerCase();
    let match = null;
    let verdict = { dismissed: false, scoped: false };
    for (const s of suppressions) {
      if (s.repository !== repoKey) continue;
      const v = tokenDismisses(s.token, r.module, r.rule);
      if (v.dismissed) {
        match = s;
        verdict = v;
        break;
      }
    }
    if (match) dismissed += n;
    byRule.push({
      repository: r.repository,
      module: r.module,
      rule: r.rule,
      findings: n,
      dismissed: Boolean(match),
      ...(r.module == null && r.rule == null ? { unattributed: true } : {}),
      ...(match
        ? {
            suppressedBy: match.token,
            scoped: verdict.scoped,
            firstSuppressedAt: match.firstSuppressedAt,
          }
        : {}),
    });
  }
  return { total, dismissed, byRule };
}

/**
 * The rolling rate. Returns three-state, never throws:
 *   { status: 'measured', windowDays, repository, scans, findings,
 *     ratePct, byRule, caveat }   (ratePct is null when no findings —
 *     an empty denominator is not a 0% rate)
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
    [scans, fired, ledger] = await Promise.all([
      scanCounts(sql, { repository, windowDays }),
      firedRules(sql, { repository, windowDays }),
      suppressionLedger(sql, { repository }),
    ]);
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

  const { total, dismissed, byRule } = tallyDismissals(fired, normalizeLedger(ledger));
  return {
    ...base,
    status: 'measured',
    scans,
    findings: { total, dismissed },
    ratePct: total === 0 ? null : Math.round((dismissed / total) * 1000) / 10,
    byRule,
  };
}

module.exports = {
  rollingFalsePositiveRate,
  tokenDismisses,
  DEFAULT_WINDOW_DAYS,
};
