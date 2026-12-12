'use strict';
/**
 * GT-C.19: the EU readiness card on /account, fed from the signed-in account's own stored scan.
 * Tenant scoping: the only identity is the verified session e-mail; every query filters `scans` on it inside
 * withTenantQuery, so no id from the client is read. Judging lives in src/core/eu-readiness-stored.js (stored modules
 * that did not run read NOT CHECKED, never PASSED). The stored row has no commit column; the card says so.
 */
const { euReadinessFromStoredModules } = require('../../../src/core/eu-readiness-stored');
const { withTenantQuery } = require('./tenant-rls');
const { storedGradeWithheldOf } = require('./gate-verdict');
const { customerOwnsRepo } = require('./repo-ownership');

const MAX_ROWS = 20;
const UNREADABLE = 'Your scans could not be read, so nothing is shown as passed. Try again shortly.';

/** @param {any} sql @param {string} rawEmail the VERIFIED session e-mail @param {{owns?: Function}} [deps] @returns {Promise<{state:'ready'|'not_checked', reason?:string, basis?:object, withheld?:string|null, report?:object}>} */
async function loadAccountEuReadiness(sql, rawEmail, deps = {}) {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!email.includes('@')) return { state: 'not_checked', reason: 'No verified e-mail on this session.' };
  const owns = deps.owns || customerOwnsRepo;
  let rows;
  try { // newest first, no `results` yet: ownership is proved before any result body is read
    rows = await withTenantQuery(sql, email, (tx) => tx`SELECT id, repo_url, completed_at FROM scans
      WHERE LOWER(customer_email) = ${email} AND status = 'completed' AND completed_at IS NOT NULL
      ORDER BY completed_at DESC LIMIT ${MAX_ROWS}`);
  } catch { return { state: 'not_checked', reason: UNREADABLE }; } // error-ok: surfaced as NOT CHECKED, never an empty pass
  if (!Array.isArray(rows) || rows.length === 0) return { state: 'not_checked', reason: 'No finished scan on this account yet, so every item is not checked.' };
  const verdict = new Map();
  for (const row of rows) {
    if (!verdict.has(row.repo_url)) {
      let o; try { o = await owns({ sql, email, repoUrl: row.repo_url }); } catch { o = { state: 'not_checked' }; } // error-ok: an unanswered ownership check authorises nothing
      verdict.set(row.repo_url, o && o.state);
    }
    if (verdict.get(row.repo_url) !== 'owned') continue;
    let full;
    try {
      [full] = await withTenantQuery(sql, email, (tx) => tx`SELECT status, score, results FROM scans
        WHERE LOWER(customer_email) = ${email} AND id = ${row.id}`);
    } catch { return { state: 'not_checked', reason: UNREADABLE }; } // error-ok: NOT CHECKED, never an empty pass
    if (!full || !Array.isArray(full.results)) return { state: 'not_checked', reason: `Your newest scan of ${row.repo_url} has no readable stored result, so no card is drawn from it.` };
    const report = euReadinessFromStoredModules(full.results);
    const withheld = storedGradeWithheldOf({ status: full.status, score: full.score, results: full.results });
    const basis = { repo: row.repo_url, scanId: String(row.id), completedAt: new Date(row.completed_at).toISOString(), commit: null, commitNote: 'The stored hosted result does not record a commit.' };
    return { state: 'ready', report, withheld, basis };
  }
  return { state: 'not_checked', reason: 'None of your finished scans is of a repository this account is shown to own (install the GitHub App on it), so no card is drawn.' };
}

module.exports = { loadAccountEuReadiness };
