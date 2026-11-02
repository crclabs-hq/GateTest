'use strict';
/**
 * The confidence-calibrator's own read of finding_dismissals, for a runner
 * that has only `node` and the repo's root dependencies.
 *
 * Why it exists (measured 2026-10-25): the store is TypeScript on the Neon
 * HTTP driver (website/app/lib/finding-feedback-store.ts) and the nightly
 * runs the trainer under plain `node` with no website dependencies, so
 * `require('../finding-feedback-store')` could never load and the calibrator
 * never read a row, DATABASE_URL or not. This module reads the same table
 * through Neon's documented SQL-over-HTTP endpoint with `fetch`: no new
 * dependency. It returns the same shape as the store's statsByRule().
 *
 * Only a Neon host is reachable that way. Any other DATABASE_URL (a local
 * PostgreSQL) throws a plain Error naming exactly that, which the calibrator
 * records as its one NOT CHECKED reason. No in-memory state is kept.
 */

const { NEON_HOST } = require('../db-driver');

function neonEndpoint(databaseUrl) {
  let u;
  try {
    u = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL is not a valid connection URL');
  }
  if (!NEON_HOST.test(u.hostname)) {
    throw new Error(`DATABASE_URL points at ${u.hostname}, which is not a Neon host, and this runner has no PostgreSQL driver to read it with`);
  }
  return `https://${u.hostname}/sql`;
}

async function query(fetchImpl, endpoint, databaseUrl, text, params) {
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Neon-Connection-String': databaseUrl },
    body: JSON.stringify({ query: text, params }),
  });
  if (!res.ok) throw new Error(`the database answered HTTP ${res.status}`);
  const body = await res.json();
  if (!body || !Array.isArray(body.rows)) throw new Error('the database answered no rows list');
  return body.rows;
}

const RULE_SQL = `SELECT rule, COUNT(*)::int AS total_dismissals,
  COUNT(DISTINCT scan_id)::int AS unique_scans, COUNT(DISTINCT ip)::int AS unique_ips,
  MIN(ts) AS first_seen_at, MAX(ts) AS last_seen_at
  FROM finding_dismissals WHERE ts >= $1 GROUP BY rule
  ORDER BY total_dismissals DESC LIMIT $2`;
const REASON_SQL = `SELECT rule, reason, COUNT(*)::int AS n FROM finding_dismissals
  WHERE ts >= $1 GROUP BY rule, reason`;

/**
 * @param {object} o
 * @param {string} o.databaseUrl
 * @param {function} [o.fetchImpl]  override (tests)
 * @returns {function(number, number=): Promise<object[]>} statsByRule
 */
function makeStatsByRule({ databaseUrl, fetchImpl }) {
  const endpoint = neonEndpoint(databaseUrl);
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('this Node has no fetch');
  return async function statsByRule(sinceDays = 90, ruleLimit = 200) {
    const since = new Date(Date.now() - sinceDays * 86_400_000).toISOString();
    const cap = Math.max(1, Math.min(1000, Math.floor(ruleLimit)));
    const rules = await query(doFetch, endpoint, databaseUrl, RULE_SQL, [since, cap]);
    const reasons = await query(doFetch, endpoint, databaseUrl, REASON_SQL, [since]);
    const byRule = new Map();
    for (const r of reasons) {
      const m = byRule.get(r.rule) || {};
      m[r.reason || 'unknown'] = r.n;
      byRule.set(r.rule, m);
    }
    return rules.map((r) => ({
      rule: r.rule,
      totalDismissals: r.total_dismissals,
      uniqueScans: r.unique_scans,
      uniqueIps: r.unique_ips,
      reasonBreakdown: byRule.get(r.rule) || {},
      firstSeenAt: r.first_seen_at ? new Date(r.first_seen_at) : null,
      lastSeenAt: r.last_seen_at ? new Date(r.last_seen_at) : null,
    }));
  };
}

module.exports = { makeStatsByRule, neonEndpoint };
