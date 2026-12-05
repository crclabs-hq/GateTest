'use strict';
/**
 * Dead-repository guard (audit 2026-11-30 A10).
 *
 * Webhooks keep arriving from frozen or renamed repositories (the frozen GitHub mirror, a renamed org), and
 * every one of them queues a scan that can only fail "Cannot access repository". After DEAD_REPO_THRESHOLD
 * consecutive not-found / no-access failures the webhook path stops queueing scans for that repository.
 *
 * Never silent, never sticky:
 *   - the suppression is a row in dead_repo_guard stating why (last_error), since when and how many events it
 *     held back, listed in /api/admin/dead-repos, and the webhook answers 202 `skipped: repo_unreachable`;
 *   - a successful scan of the repository clears it, and so does a webhook that names a DIFFERENT App
 *     installation than the one that failed (a reinstall);
 *   - only the typed not-found / no-access kinds count. A timeout, rate limit, host outage or crash neither
 *     counts nor clears, so a repository that is working is never suppressed;
 *   - the store failing (or no sql) fails OPEN: the scan is queued.
 * The queue store is not touched: the worker and the two webhook handlers call in.
 */

const DEAD_REPO_THRESHOLD = 3;
const DEFAULT_HOST = 'gluecron'; // retired-ok: stored host compatibility name
/** Typed read failures (GitHostReadError kinds in the git-host client) that mean the repository is not there for us. */
const GONE_KINDS = new Set(['credential_rejected', 'tree_refused']);
const RETRYABLE_HINT_RE = /rate limit|secondary limit|abuse detection|timed? ?out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|\b50[234]\b/i;
const GONE_TEXT_RE = /^(?:\[terminal\] )?Cannot access repository [^:]+: .*(?:not found|no access|\b404\b|\b403\b|bad credentials|forbidden)/i;

/** True when a failed scan says the repository is not reachable (not found / no access), never a transient fault. */
function isRepoGoneResult(scanResult, message) {
  const reason = scanResult && typeof scanResult.notCheckedReason === 'string' ? scanResult.notCheckedReason : '';
  const m = /^git-host:([a-z_]+)$/.exec(reason);
  if (m) return GONE_KINDS.has(m[1]);
  const text = String(message || (scanResult && scanResult.error) || '');
  if (RETRYABLE_HINT_RE.test(text)) return false;
  return GONE_TEXT_RE.test(text);
}

const keyOf = (repository) => String(repository || '').toLowerCase();
const posInt = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

/**
 * Record a finished scan's outcome. `gone` = a not-found / no-access failure; `ok` = a scan that completed.
 * Anything else (a transient failure) changes nothing. Never throws.
 * @returns {Promise<{state: 'counted'|'suppressed'|'cleared'|'unchanged'|'not_checked', consecutive?: number}>}
 */
async function recordScanOutcome({ sql, host, repository, installationId, jobId, gone, ok, error, threshold = DEAD_REPO_THRESHOLD }) {
  if (typeof sql !== 'function' || !repository || (!gone && !ok)) return { state: 'unchanged' };
  const h = String(host || DEFAULT_HOST);
  const k = keyOf(repository);
  try {
    if (ok) {
      const rows = await sql`
        UPDATE dead_repo_guard SET consecutive = 0, suppressed_at = NULL, cleared_at = NOW(), cleared_reason = 'scan_succeeded'
        WHERE host = ${h} AND repo_lower = ${k} AND (consecutive > 0 OR suppressed_at IS NOT NULL)
        RETURNING 1 AS cleared`;
      return { state: Array.isArray(rows) && rows.length > 0 ? 'cleared' : 'unchanged' };
    }
    const rows = await sql`
      INSERT INTO dead_repo_guard AS d (host, repo_lower, repository, consecutive, last_error, installation_id, last_job_id, first_failure_at, last_failure_at)
      VALUES (${h}, ${k}, ${String(repository)}, 1, ${String(error || '').slice(0, 500)}, ${posInt(installationId)}, ${posInt(jobId)}, NOW(), NOW())
      ON CONFLICT (host, repo_lower) DO UPDATE SET
        consecutive = CASE WHEN d.last_job_id IS NOT NULL AND d.last_job_id = EXCLUDED.last_job_id THEN d.consecutive ELSE d.consecutive + 1 END,
        last_job_id = EXCLUDED.last_job_id,
        first_failure_at = CASE WHEN d.consecutive = 0 THEN NOW() ELSE d.first_failure_at END,
        last_failure_at = NOW(),
        last_error = EXCLUDED.last_error,
        installation_id = EXCLUDED.installation_id,
        cleared_at = NULL, cleared_reason = NULL,
        suppressed_at = CASE WHEN d.suppressed_at IS NULL AND (CASE WHEN d.last_job_id IS NOT NULL AND d.last_job_id = EXCLUDED.last_job_id THEN d.consecutive ELSE d.consecutive + 1 END) >= ${threshold}::int THEN NOW() ELSE d.suppressed_at END
      RETURNING consecutive, suppressed_at IS NOT NULL AS suppressed`;
    const r = rows && rows[0];
    return { state: r && r.suppressed ? 'suppressed' : 'counted', consecutive: r ? Number(r.consecutive) : undefined };
  } catch (err) { // error-ok — bookkeeping must never fail a scan; reported as not checked
    console.warn('[dead-repo-guard] record failed (continuing):', err && err.message ? err.message : err);
    return { state: 'not_checked' };
  }
}

/**
 * Should a webhook for this repository be queued? `{ skip: false }` unless the repository is suppressed AND the
 * event names the same App installation that failed. A different installation (reinstall) clears it.
 * Fails open.
 */
async function checkWebhook({ sql, host, repository, installationId }) {
  if (typeof sql !== 'function' || !repository) return { skip: false };
  const h = String(host || DEFAULT_HOST);
  const k = keyOf(repository);
  try {
    const rows = await sql`SELECT consecutive, last_error, suppressed_at, installation_id FROM dead_repo_guard
      WHERE host = ${h} AND repo_lower = ${k} AND suppressed_at IS NOT NULL`;
    const r = rows && rows[0];
    if (!r || !r.suppressed_at) return { skip: false }; // the row must itself say suppressed, whatever the query returned
    const seen = posInt(installationId);
    if (seen !== null && r.installation_id !== null && r.installation_id !== undefined && Number(r.installation_id) !== seen) {
      await sql`UPDATE dead_repo_guard SET consecutive = 0, suppressed_at = NULL, cleared_at = NOW(), cleared_reason = 'reinstalled'
        WHERE host = ${h} AND repo_lower = ${k}`;
      return { skip: false, cleared: 'reinstalled' };
    }
    await sql`UPDATE dead_repo_guard SET suppressed_events = suppressed_events + 1 WHERE host = ${h} AND repo_lower = ${k}`;
    return { skip: true, reason: 'repo_unreachable', consecutive: Number(r.consecutive), lastError: r.last_error, since: r.suppressed_at };
  } catch (err) { // error-ok — fail open: an unreadable guard never drops a scan
    console.warn('[dead-repo-guard] check failed (queueing the scan):', err && err.message ? err.message : err);
    return { skip: false };
  }
}

/** The App installation id a queue row's metadata carries (object or JSON text), else null. */
function installationOfJob(job) {
  let md = job && job.metadata;
  if (typeof md === 'string') { try { md = JSON.parse(md); } catch { md = null; } } // error-ok — unparseable metadata names no installation
  return md && typeof md === 'object' ? posInt(md.installationId) : null;
}

/**
 * The worker's one call: a scan finished (`ok`) or failed with `scanResult` / `message`. A failure counts only when
 * it is the job's FINAL one (`final`, not a retry attempt), and once per job id: a job's retries are one push.
 * Never throws.
 */
function recordJobOutcome({ sql, job, ok, scanResult, message, final = true }) {
  if (!job) return Promise.resolve({ state: 'unchanged' });
  const gone = !ok && final !== false && isRepoGoneResult(scanResult, message);
  return recordScanOutcome({
    sql, host: job.host, repository: job.repository, installationId: installationOfJob(job), jobId: job.id, gone, ok: Boolean(ok), error: message,
  });
}

/** The admin list: every repository with a failure run or a suppression, suppressed first. */
async function listDeadRepos(sql) {
  return sql`SELECT host, repository, consecutive, last_error, installation_id, first_failure_at, last_failure_at,
    suppressed_at, suppressed_events, cleared_at, cleared_reason
    FROM dead_repo_guard ORDER BY (suppressed_at IS NULL), last_failure_at DESC NULLS LAST LIMIT 200`;
}

/** Admin override: clear one repository. Returns whether a row changed. */
async function clearDeadRepo(sql, { host, repository }) {
  const rows = await sql`UPDATE dead_repo_guard SET consecutive = 0, suppressed_at = NULL, cleared_at = NOW(), cleared_reason = 'admin'
    WHERE host = ${String(host || DEFAULT_HOST)} AND repo_lower = ${keyOf(repository)} RETURNING 1 AS cleared`;
  return Array.isArray(rows) && rows.length > 0;
}

module.exports = { DEAD_REPO_THRESHOLD, isRepoGoneResult, recordScanOutcome, recordJobOutcome, checkWebhook, listDeadRepos, clearDeadRepo };
