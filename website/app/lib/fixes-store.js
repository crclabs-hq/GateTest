/**
 * Phase 6.1.10 — "Fixed by GateTest" public registry store.
 *
 * Every PR that GateTest ships is logged here for social proof + the
 * public registry page at /fixes. Unlike scan_fingerprint (privacy-first),
 * this table stores public-safe data only: the repo's public name, the PR
 * URL (already public on GitHub), tier, and issue counts.
 *
 * Privacy contract:
 *   - repo_name = owner/repo from the public GitHub URL — already public.
 *   - pr_url = the GitHub PR URL — already public.
 *   - NO source code, NO file paths, NO secret values.
 *   - message is an optional short human-readable summary (≤500 chars).
 *
 * Pattern: stateless helpers that accept a sql tagged-template so tests can
 * inject a fake-sql. Safe for Vercel serverless.
 */

const { assertSchema } = require('./migrate/require-schema');
const { publicRepoNames } = require('./scan-history-store');

const PAGE_SIZE = 50;

/** The table is owned by website/migrations/schema (ADR-003); a database behind it throws schema_not_checked. */
async function ensureFixesTable(sql) {
  if (typeof sql !== 'function') throw new Error('ensureFixesTable: sql is required');
  await assertSchema(1);
}

/**
 * Record a delivered fix PR. Called by /api/scan/fix after pr_url is known.
 *
 * @param {object} opts
 * @param {Function} opts.sql
 * @param {string}   opts.repoName       e.g. "Gate-Test/Vapron"
 * @param {string}   opts.prUrl          full GitHub PR URL
 * @param {string}   [opts.tier]         quick|full|scan_fix|nuclear
 * @param {number}   [opts.errorsFixed]
 * @param {number}   [opts.warningsFixed]
 * @param {string[]} [opts.modulesFired]
 * @param {string}   [opts.message]      ≤500 char summary
 */
async function recordFix(opts) {
  const {
    sql, repoName, prUrl,
    tier = 'full',
    errorsFixed = 0,
    warningsFixed = 0,
    modulesFired = [],
    message = null,
  } = opts;
  if (typeof sql !== 'function') throw new Error('recordFix: sql is required');
  if (!repoName || !prUrl) throw new Error('recordFix: repoName and prUrl are required');

  const msg = message ? String(message).slice(0, 500) : null;

  await ensureFixesTable(sql);
  const rows = await sql`
    INSERT INTO fixes_log (repo_name, pr_url, tier, errors_fixed, warnings_fixed, modules_fired, message)
    VALUES (
      ${repoName},
      ${prUrl},
      ${tier},
      ${Math.max(0, Number(errorsFixed) || 0)},
      ${Math.max(0, Number(warningsFixed) || 0)},
      ${modulesFired},
      ${msg}
    )
    RETURNING id, created_at
  `;
  return rows[0] || null;
}

/**
 * The fix-log repo names whose repository is public RIGHT NOW: the newest scan states public and no signed
 * visibility change is as new (the one predicate, scan-history-store `publicRepoNames`). Unknown is private.
 * fixes_log records no host: a name is read as github.com, and a repo that is not there is not public.
 */
async function publicFixRepoNames(sql) {
  const rows = await sql`SELECT DISTINCT repo_name FROM fixes_log`;
  const names = (rows || []).map((r) => r.repo_name).filter((n) => typeof n === 'string');
  return [...(await publicRepoNames(sql, names))];
}

/**
 * Paginated list of fixes of PUBLIC repositories only, newest first. A row carries no repository identity (no name,
 * no hash, no PR link) and never the free-text message: tier, counts, modules and the time are all it says.
 */
async function listFixes(opts = {}) {
  const { sql, page = 1 } = opts;
  if (typeof sql !== 'function') throw new Error('listFixes: sql is required');
  await ensureFixesTable(sql);

  const pageNum = Math.max(1, Number(page) || 1);
  const offset = (pageNum - 1) * PAGE_SIZE;
  const names = await publicFixRepoNames(sql);
  if (names.length === 0) {
    return { fixes: [], pagination: { page: pageNum, pageSize: PAGE_SIZE, total: 0, totalPages: 1 } };
  }

  const [rows, countRows] = await Promise.all([
    sql`
      SELECT id, created_at, tier, errors_fixed, warnings_fixed, modules_fired
      FROM fixes_log
      WHERE repo_name = ANY(${names})
      ORDER BY created_at DESC
      LIMIT ${PAGE_SIZE} OFFSET ${offset}
    `,
    sql`SELECT COUNT(*)::int AS total FROM fixes_log WHERE repo_name = ANY(${names})`,
  ]);

  const total = countRows[0]?.total ?? 0;
  return {
    fixes: rows,
    pagination: {
      page: pageNum,
      pageSize: PAGE_SIZE,
      total,
      totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    },
  };
}

/**
 * Aggregate stats for the stats banner on /fixes, over PUBLIC repositories only.
 */
async function getFixStats(opts = {}) {
  const { sql } = opts;
  if (typeof sql !== 'function') throw new Error('getFixStats: sql is required');
  await ensureFixesTable(sql);

  const empty = { total_fixes: 0, total_errors_fixed: 0, total_warnings_fixed: 0, unique_repos: 0 };
  const names = await publicFixRepoNames(sql);
  if (names.length === 0) return empty;
  const rows = await sql`
    SELECT
      COUNT(*)::int                        AS total_fixes,
      COALESCE(SUM(errors_fixed),0)::int   AS total_errors_fixed,
      COALESCE(SUM(warnings_fixed),0)::int AS total_warnings_fixed,
      COUNT(DISTINCT repo_name)::int       AS unique_repos
    FROM fixes_log
    WHERE repo_name = ANY(${names})
  `;
  return rows[0] || empty;
}

module.exports = { ensureFixesTable, recordFix, listFixes, getFixStats, PAGE_SIZE };
