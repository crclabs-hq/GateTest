'use strict';
/**
 * Which pull request a head belongs to, read from the queue's own earlier rows.
 *
 * WHY (2026-11-21). Merjax's re-request (src/lib/gatetest-rerequest.ts) sends `attempt` 2, 3, ... and
 * no `pullRequestNumber`. Measured on the production queue: Tallrig PR 9604 head 450762bec5, the first
 * scan (row 8283) had pull_request_number 9604; the hand re-requests (rows 8582, 8663) had NULL, so a
 * re-requested PR scan lost its diff scope and could not coalesce with the PR's row. A request that
 * names no PR for a head we already scanned AS a PR is the same PR: read it from that row.
 *
 * Read-only, tenant-scoped (repository + host), parameterised. Never throws: an unreadable lookup is
 * `null` (the row stays PR-less, as before), logged.
 */

/**
 * @param {Function} sql   Neon-style tagged template
 * @param {{repository:string, sha:string, host?:string}} q
 * @returns {Promise<number|null>}
 */
async function findPullRequestForHead(sql, { repository, sha, host = 'gluecron' }) {
  if (typeof sql !== 'function' || typeof repository !== 'string' || typeof sha !== 'string') return null;
  try {
    const rows = await sql`
      SELECT pull_request_number FROM scan_queue
      WHERE repository = ${repository} AND host = ${host} AND sha = ${sha.toLowerCase()}
        AND pull_request_number IS NOT NULL
      ORDER BY id DESC LIMIT 1`;
    const n = rows && rows[0] ? Number(rows[0].pull_request_number) : NaN;
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch (err) { // error-ok — the lookup is a refinement; failing open leaves the row PR-less, as before
    console.error('[scan-pr-lookup] lookup failed:', err && err.message ? err.message : err);
    return null;
  }
}

/** A re-request: Merjax's `attempt` 2+ (gatetest-rerequest.ts) or an explicit `reason: "rerequest"`. */
function isRerequest(parsed, payload) {
  const attempt = parsed && typeof parsed === 'object' ? Number(parsed.attempt) : NaN;
  return (Number.isInteger(attempt) && attempt > 1) || (payload && payload.reason === 'rerequest');
}

module.exports = { findPullRequestForHead, isRerequest };
