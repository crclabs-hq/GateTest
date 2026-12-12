'use strict';
/**
 * GT-4.6: requeue hosted scans that were dead-lettered by OUR fault.
 *
 * The one place a `dead` scan_queue row goes back to `queued`. Never a bulk
 * mode: the operator names the exact `last_error` text and a `since` time.
 *
 * Rerun side effects (read before changing eligibility), all in scan-worker.js:
 *  - Host verdict: a rerun posts one commit status (same context, overwrites) and
 *    one sticky PR comment (PATCHed in place, github-callback.js idempotency
 *    marker). Both would overwrite a NEWER head's verdict if an old scan reran
 *    after it, so a row is eligible only when no newer row exists for its target.
 *  - Duplicate-event keys: the SAME row is reused (event_id UNIQUE untouched), so
 *    no second row and no duplicate-event collision is possible.
 *  - Usage ledger / Stripe / credits: a dead row wrote none (recordUsage runs only
 *    after a successful markDone), so a successful rerun writes exactly one. The
 *    `api` host is EXCLUDED: its rows are paid one-off scans billed by the API
 *    caller's ledger and answered by polling, never a host callback. Rows whose
 *    metadata carries any paid / Stripe / credit key are excluded too.
 *  - E-mail: the repo-host path sends none; the Merjax hook may notify the owner
 *    on a failed verdict, so a row is requeued at most once (`requeuedFromDead`).
 *  - Refunds: nothing here refunds or charges; paid rows are excluded above.
 */

const MAX_BATCH = 200;
const DEFAULT_BATCH = 25;
const FETCH_CAP = 2000;
const REPO_HOSTS = ['github', 'gluecron']; // retired-ok: stored host identifiers (compatibility names)
const PAID_METADATA_KEYS = ['isPaidScan', 'paid', 'tier', 'stripeSessionId', 'sessionId', 'stripeCustomerId',
  'stripeSubscriptionId', 'paymentIntent', 'paymentIntentId', 'creditId', 'credits', 'refund', 'refundId', 'amount'];
const MARKER = 'requeuedFromDead';

/** SQL fragment text is fixed; every value is a bound parameter. */
async function findCandidates(sql, { errorText, since }) {
  return sql`
    SELECT q.id, q.host, q.repository, q.ref, q.pull_request_number, q.attempts, q.triggered_by, q.completed_at,
           q.metadata,
           (SELECT n.status FROM scan_queue n
             WHERE n.id > q.id AND n.host = q.host AND lower(n.repository) = lower(q.repository)
               AND ((q.pull_request_number IS NOT NULL AND n.pull_request_number = q.pull_request_number)
                 OR (q.ref IS NOT NULL AND n.ref = q.ref))
             ORDER BY n.id DESC LIMIT 1) AS newer_status
      FROM scan_queue q
     WHERE q.status = 'dead' AND q.last_error = ${errorText} AND q.completed_at >= ${since}::timestamptz
     ORDER BY q.id DESC
     LIMIT ${FETCH_CAP}`;
}

function metaOf(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') { try { const p = JSON.parse(raw); return p && typeof p === 'object' ? p : {}; } catch (_e) { return {}; } }
  return {};
}

/** Why this dead row must not be requeued, or null when it may be. */
function skipReason(row) {
  const meta = metaOf(row.metadata);
  if (!REPO_HOSTS.includes(row.host)) return `host-${row.host}-not-requeued (paid one-off or non-repository work)`;
  if (/^api_key:|^req:/.test(String(row.triggered_by || ''))) return 'api-triggered (usage ledger / billing)';
  const paid = PAID_METADATA_KEYS.find((k) => Object.prototype.hasOwnProperty.call(meta, k));
  if (paid) return `paid-or-billing-metadata (${paid})`;
  if (Object.prototype.hasOwnProperty.call(meta, MARKER)) return 'already-requeued-once';
  if (row.newer_status) return `newer-job-exists (${row.newer_status})`;
  return null;
}

function plan(rows, limit) {
  const eligible = [];
  const skipped = [];
  for (const row of rows) {
    const reason = skipReason(row);
    if (reason) skipped.push({ id: Number(row.id), reason });
    else if (eligible.length >= limit) skipped.push({ id: Number(row.id), reason: 'over-batch-limit' });
    else eligible.push(row);
  }
  return { eligible, skipped };
}

/**
 * One statement. Rechecks every guard inside the UPDATE so a row claimed, finished
 * or superseded since the SELECT is left alone (a concurrent worker wins).
 * `last_error` is kept; the old error, attempts and time go in metadata.requeuedFromDead.
 */
async function applyRequeue(sql, { errorText, ids }) {
  if (ids.length === 0) return [];
  return sql`
    UPDATE scan_queue q
       SET status = 'queued', attempts = 0, started_at = NULL, completed_at = NULL, next_run_at = NOW(),
           metadata = COALESCE(q.metadata, '{}'::jsonb) || jsonb_build_object(${MARKER}::text,
             jsonb_build_object('at', NOW(), 'previousError', q.last_error, 'previousAttempts', q.attempts,
                                'previousCompletedAt', q.completed_at))
     WHERE q.id IN (SELECT (jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))::bigint)
       AND q.status = 'dead' AND q.last_error = ${errorText}
       AND q.host IN (SELECT jsonb_array_elements_text(${JSON.stringify(REPO_HOSTS)}::jsonb))
       AND NOT (COALESCE(q.metadata, '{}'::jsonb) ? ${MARKER}::text)
       AND NOT EXISTS (SELECT 1 FROM scan_queue n
             WHERE n.id > q.id AND n.host = q.host AND lower(n.repository) = lower(q.repository)
               AND ((q.pull_request_number IS NOT NULL AND n.pull_request_number = q.pull_request_number)
                 OR (q.ref IS NOT NULL AND n.ref = q.ref)))
    RETURNING q.id`;
}

async function runRequeue(sql, { errorText, since, limit = DEFAULT_BATCH, apply = false }) {
  const rows = await findCandidates(sql, { errorText, since });
  const { eligible, skipped } = plan(rows, limit);
  const report = {
    mode: apply ? 'apply' : 'dry-run', matched: rows.length, fetchTruncated: rows.length >= FETCH_CAP,
    eligible: eligible.map((r) => Number(r.id)), skipped, requeued: [], lostRace: [],
  };
  if (!apply) return report;
  const moved = await applyRequeue(sql, { errorText, ids: report.eligible });
  report.requeued = (moved || []).map((r) => Number(r.id));
  report.lostRace = report.eligible.filter((id) => !report.requeued.includes(id));
  return report;
}

module.exports = { runRequeue, plan, skipReason, MAX_BATCH, DEFAULT_BATCH, FETCH_CAP, PAID_METADATA_KEYS, MARKER };
