'use strict';
/**
 * GT-F.99: a CI fix that could not run is shown where the customer reads the
 * scan, not only in the operator's audit_log (GT-F.91 records the row).
 *
 * One definition of (a) which `ci_fix.not_checked` row belongs to a repository,
 * (b) how its recorded reason is worded for a customer. A repository with no
 * such row inside the window gets no notice (a ci-fix that ran records none).
 */

const ACTION = 'ci_fix.not_checked';
/** A not-checked CI fix stays visible this long. */
const WINDOW_HOURS = 72;

const REASON_WORDS = {
  daily_budget_reached: 'the daily automatic-fix budget was reached',
  budget_misconfigured: 'the automatic-fix budget is misconfigured',
  budget_ledger_unavailable: 'the automatic-fix budget could not be read',
  dispatch_network: 'the fix service could not be reached',
  dispatch_http_5xx: 'the fix service was temporarily unavailable',
  dispatch_http_403: 'the fix service refused the request',
  dispatch_http_429: 'the fix service was rate limited',
};

function reasonInWords(reason) {
  if (typeof reason === 'string' && REASON_WORDS[reason]) return REASON_WORDS[reason];
  if (typeof reason === 'string' && /^dispatch_http_\d+$/.test(reason)) return 'the fix service did not accept the request';
  if (typeof reason === 'string' && /operator GitHub token/.test(reason)) return 'automatic fixing is not set up on this server';
  return 'the automatic fix could not be started';
}

/** owner/repo from a repo URL or "owner/repo"; null when it is neither. */
function repoSlug(repoUrl) {
  if (typeof repoUrl !== 'string') return null;
  const m = repoUrl.trim().replace(/\.git$/, '').match(/([^/:\s]+)\/([^/\s]+)$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The customer-facing notice for the newest matching row, or null. */
function ciFixNoticeFromRows(rows) {
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return null;
  const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  const sha = typeof meta.headSha === 'string' ? meta.headSha.slice(0, 7) : null;
  const why = reasonInWords(meta.reason);
  return {
    status: 'not_checked',
    headSha: sha,
    at: row.created_at || null,
    sentence: `CI fix not checked${sha ? ` for ${sha}` : ''}: ${why}. Your CI run was not fixed automatically.`,
  };
}

/** Never throws: an unreadable audit log gives null (no notice); the status answer is unchanged. */
async function loadCiFixNotice(sql, repoUrl, now = Date.now()) {
  const slug = repoSlug(repoUrl);
  if (!slug || typeof sql !== 'function') return null;
  try {
    const since = new Date(now - WINDOW_HOURS * 3600 * 1000).toISOString();
    const like = `${slug.replace(/[\\%_]/g, '\\$&')}@%`;
    const rows = await sql`SELECT created_at, metadata FROM audit_log
      WHERE action = ${ACTION} AND resource_id LIKE ${like} AND created_at >= ${since}
      ORDER BY created_at DESC LIMIT 1`;
    return ciFixNoticeFromRows(rows);
  } catch { // error-ok — a missing audit table means no notice, never a failed status read
    return null;
  }
}

module.exports = { ACTION, WINDOW_HOURS, reasonInWords, repoSlug, ciFixNoticeFromRows, loadCiFixNotice };
