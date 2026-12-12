'use strict';
/**
 * GT-C.19: the EU AI Act / EU CRA readiness card on /account, fed from the signed-in account's own stored scan.
 *
 * Tenant scoping: the only identity is the verified session e-mail the caller passes; the single query filters
 * `scans` on it inside withTenantQuery (the same filter /api/dashboard uses), so no id from the client is read.
 * Honesty: the items are judged by the engine builder (src/core/eu-readiness.js, the one definition). A stored
 * module that did not run, crashed, was cut, or whose findings were not stored is handed over as SKIPPED, so its
 * items read NOT CHECKED with a reason, never PASSED. A hosted scan stores no SBOM/VEX/AIBOM/signing artifact, so
 * those items are NOT CHECKED. The stored row has no commit column; the card says so instead of inventing one.
 */
const { buildEuReadiness } = require('../../../src/core/eu-readiness');
const { withTenantQuery } = require('./tenant-rls');
const { storedGradeWithheldOf } = require('./gate-verdict');
const { customerOwnsRepo } = require('./repo-ownership');

const MAX_ROWS = 20;
const UNREADABLE = 'Your scans could not be read, so nothing is shown as passed. Try again shortly.';
const NO_STANDING = 'stored findings carry no confidence or standing, so none is reported as blocking';
const NO_ARTIFACT = 'a hosted scan stores no release artifact (SBOM, VEX, AI bill of materials, signature): run gatetest eu-readiness in the repository';

/** Stored hosted module envelopes (cli-engine-runner translateResult) -> the engine summary buildEuReadiness reads.
 * Allow-list: a module ran only when translateResult wrote status 'passed', or 'failed' with at least one stored finding,
 * and nothing says it was cut, crashed or partial-blind. Anything else (no status, unknown word, null) is not-run.
 * A stored finding carries no confidence, standing or suppression, so an error is handed over as a warning: never BLOCKED. */
function summaryFromStoredModules(modules) {
  const results = (Array.isArray(modules) ? modules : []).filter((m) => m && typeof m.name === 'string').map((m) => {
    const found = (Array.isArray(m.findings) ? m.findings : []).filter((f) => f && f.severity !== 'info');
    const unfindable = Number(m.issues) > 0 && found.length === 0; // issues counted but their records are not stored
    const cut = m.skipped || m.crashed || (m.notChecked && found.length === 0);
    const ran = !cut && !unfindable && (m.status === 'passed' || (m.status === 'failed' && found.length > 0));
    return {
      module: m.name,
      status: ran ? 'passed' : 'skipped',
      checks: ran ? found.map((f) => ({ name: f.rule, passed: false, severity: 'warning', file: f.file, line: f.line })) : [],
    };
  });
  return { results };
}

function cardOf(row) {
  const withheld = storedGradeWithheldOf({ status: row.status, score: row.score, results: row.results });
  const report = buildEuReadiness(summaryFromStoredModules(row.results), {});
  for (const sc of Object.values(report.scorecards)) {
    for (const item of sc.items) {
      item.reasons = item.reasons.map((r) => (r === 'no project root supplied' ? NO_ARTIFACT : r));
      if (item.evidence.findings.length > 0) item.reasons.push(NO_STANDING);
    }
  }
  return { report, withheld };
}

/**
 * @param {any} sql
 * @param {string} rawEmail the VERIFIED session e-mail
 * @param {{owns?: Function}} [deps]
 * @returns {Promise<{state:'ready'|'not_checked', reason?:string, basis?:object, withheld?:string|null, report?:object}>}
 */
async function loadAccountEuReadiness(sql, rawEmail, deps = {}) {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!email.includes('@')) return { state: 'not_checked', reason: 'No verified e-mail on this session.' };
  const owns = deps.owns || customerOwnsRepo;
  let rows;
  try { // newest first, no `results` yet: ownership is proved before any result body is read
    rows = await withTenantQuery(sql, email, (tx) => tx`SELECT id, repo_url, completed_at FROM scans
      WHERE LOWER(customer_email) = ${email} AND status = 'completed' AND completed_at IS NOT NULL
      ORDER BY completed_at DESC LIMIT ${MAX_ROWS}`);
  } catch { // error-ok: surfaced as NOT CHECKED, never an empty pass
    return { state: 'not_checked', reason: UNREADABLE };
  }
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
    const { report, withheld } = cardOf(full);
    return {
      state: 'ready', report, withheld,
      basis: { repo: row.repo_url, scanId: String(row.id), completedAt: new Date(row.completed_at).toISOString(), commit: null, commitNote: 'The stored hosted result does not record a commit.' },
    };
  }
  return { state: 'not_checked', reason: 'None of your finished scans is of a repository this account is shown to own (install the GitHub App on it), so no card is drawn.' };
}

module.exports = { loadAccountEuReadiness, summaryFromStoredModules };
