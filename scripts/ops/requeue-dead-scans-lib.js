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
const MIN_PATTERN = 12; // shorter text would match unrelated failures
const MAX_PATTERN = 300;

/** Escape LIKE metacharacters so operator text is always literal (ESCAPE '\\'). */
function escapeLike(text) { return String(text).replace(/[\\%_]/g, (c) => `\\${c}`); }

/**
 * Operator match spec -> bound values. kind: exact | prefix | contains | any (list mode only).
 * Refuses empty or short patterns; the SQL text never contains operator input.
 */
function matchSpec({ errorText, errorPrefix, errorLike } = {}) {
  const given = [['exact', errorText], ['prefix', errorPrefix], ['contains', errorLike]].filter(([, v]) => v !== undefined && v !== '');
  if (given.length === 0) return { kind: 'any', value: '', pattern: '' };
  if (given.length > 1) throw new Error('give only one of --error-text, --error-prefix, --error-like');
  const [kind, raw] = given[0];
  const text = String(raw).trim();
  if (kind !== 'exact' && text.length < MIN_PATTERN) throw new Error(`--error-${kind === 'prefix' ? 'prefix' : 'like'} needs at least ${MIN_PATTERN} characters`);
  if (!text) throw new Error('--error-text is required: the exact last_error text to match');
  if (text.length > MAX_PATTERN) throw new Error(`error text is longer than ${MAX_PATTERN} characters`);
  if (kind === 'exact') return { kind, value: String(raw), pattern: '' };
  return { kind, value: '', pattern: kind === 'prefix' ? `${escapeLike(text)}%` : `%${escapeLike(text)}%` };
}

/** Printable, secret-free, single-line form of a stored error for the operator. */
function safeText(raw, max = 160) {
  let t = String(raw === null || raw === undefined ? '' : raw)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]*@\S*/gi, '[redacted-url]')
    .replace(/\b(password|passwd|secret|token|api[_-]?key|authorization)\s*[=:]\s*\S+/gi, '$1=[redacted]')
    .replace(/\bbearer\s+\S+/gi, 'bearer [redacted]')
    .replace(/\b(?:ghp|gho|ghs|github_pat|sk|sk_live|whsec|xox[abp])[_-][A-Za-z0-9_-]{8,}/g, '[redacted-token]')
    .replace(/\b[A-Za-z0-9+/_=-]{32,}\b/g, '[redacted-token]')
    .trim();
  if (t.length > max) t = `${t.slice(0, max)}...`;
  return t;
}

/** SQL fragment text is fixed; every value is a bound parameter. */
async function findCandidates(sql, { match, since }) {
  return sql`
    SELECT q.id, q.last_error, q.host, q.repository, q.ref, q.pull_request_number, q.attempts, q.triggered_by, q.completed_at,
           q.metadata,
           (SELECT n.status FROM scan_queue n
             WHERE n.id > q.id AND n.host = q.host AND lower(n.repository) = lower(q.repository)
               AND ((q.pull_request_number IS NOT NULL AND n.pull_request_number = q.pull_request_number)
                 OR (q.ref IS NOT NULL AND n.ref = q.ref))
             ORDER BY n.id DESC LIMIT 1) AS newer_status
      FROM scan_queue q
     WHERE q.status = 'dead' AND (${match.kind}::text = 'any' OR (${match.kind}::text = 'exact' AND q.last_error = ${match.value}::text)
          OR (${match.kind}::text IN ('prefix', 'contains') AND q.last_error LIKE ${match.pattern}::text ESCAPE '\\'))
       AND q.completed_at >= ${since}::timestamptz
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
  if (row.pull_request_number === null || row.pull_request_number === undefined) {
    if (row.ref === null || row.ref === undefined || row.ref === '') return 'no-target (pull_request_number and ref are both NULL; a newer job cannot be checked)';
  }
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
async function applyRequeue(sql, { match, ids }) {
  if (ids.length === 0) return [];
  return sql`
    UPDATE scan_queue q
       SET status = 'queued', attempts = 0, started_at = NULL, completed_at = NULL, next_run_at = NOW(),
           metadata = COALESCE(q.metadata, '{}'::jsonb) || jsonb_build_object(${MARKER}::text,
             jsonb_build_object('at', NOW(), 'previousError', q.last_error, 'previousAttempts', q.attempts,
                                'previousCompletedAt', q.completed_at))
     WHERE q.id IN (SELECT (jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))::bigint)
       AND q.status = 'dead'
       AND (${match.kind}::text = 'any' OR (${match.kind}::text = 'exact' AND q.last_error = ${match.value}::text)
          OR (${match.kind}::text IN ('prefix', 'contains') AND q.last_error LIKE ${match.pattern}::text ESCAPE '\\'))
       AND (q.pull_request_number IS NOT NULL OR q.ref IS NOT NULL)
       AND q.host IN (SELECT jsonb_array_elements_text(${JSON.stringify(REPO_HOSTS)}::jsonb))
       AND NOT (COALESCE(q.metadata, '{}'::jsonb) ? ${MARKER}::text)
       AND NOT EXISTS (SELECT 1 FROM scan_queue n
             WHERE n.id > q.id AND n.host = q.host AND lower(n.repository) = lower(q.repository)
               AND ((q.pull_request_number IS NOT NULL AND n.pull_request_number = q.pull_request_number)
                 OR (q.ref IS NOT NULL AND n.ref = q.ref)))
    RETURNING q.id`;
}

/** Read-only: every distinct dead last_error since `since`, with counts, range and eligible count. */
async function listDead(sql, { since }) {
  const rows = await findCandidates(sql, { match: matchSpec({}), since });
  const groups = new Map();
  for (const r of rows) {
    const key = String(r.last_error === undefined ? '' : r.last_error);
    const g = groups.get(key) || { error: safeText(key), count: 0, eligible: 0, first: null, last: null };
    g.count += 1;
    if (!skipReason(r)) g.eligible += 1;
    const t = r.completed_at ? new Date(r.completed_at).toISOString() : null;
    if (t && (!g.first || t < g.first)) g.first = t;
    if (t && (!g.last || t > g.last)) g.last = t;
    groups.set(key, g);
  }
  return { total: rows.length, fetchTruncated: rows.length >= FETCH_CAP,
    groups: [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 30) };
}

async function runRequeue(sql, { errorText, errorPrefix, errorLike, since, limit = DEFAULT_BATCH, apply = false }) {
  const match = matchSpec({ errorText, errorPrefix, errorLike });
  if (match.kind === 'any') throw new Error('an error match is required (use listDead to browse)');
  const rows = await findCandidates(sql, { match, since });
  const { eligible, skipped } = plan(rows, limit);
  const report = {
    mode: apply ? 'apply' : 'dry-run', matched: rows.length, fetchTruncated: rows.length >= FETCH_CAP,
    eligible: eligible.map((r) => Number(r.id)), skipped, requeued: [], lostRace: [],
  };
  if (!apply) return report;
  const moved = await applyRequeue(sql, { match, ids: report.eligible });
  report.requeued = (moved || []).map((r) => Number(r.id));
  report.lostRace = report.eligible.filter((id) => !report.requeued.includes(id));
  return report;
}

module.exports = { runRequeue, listDead, matchSpec, escapeLike, safeText, plan, skipReason, MAX_BATCH, DEFAULT_BATCH, FETCH_CAP, MIN_PATTERN, PAID_METADATA_KEYS, MARKER };
