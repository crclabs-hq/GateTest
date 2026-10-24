'use strict';
/**
 * heal_log — the ONE definition of the production-error intake table
 * (Doctrine #4). Required by both writers: the Sentry webhook
 * (website/app/api/heal/sentry-webhook/route.ts), which OBSERVES an error,
 * and the medic surgeon rung (website/app/lib/medic/surgeon.js), which
 * diagnoses it under the medic's budgets and proposes a draft PR.
 *
 * KI #119 rung (a), 2026-10-24: until this module the webhook spent the
 * platform's AI key synchronously on every Sentry alert and opened a GitHub
 * issue on a repository whose main is FROZEN — the issue reached nobody and
 * the response said `healed: true` over it. The webhook now writes one row
 * in status `observed`; everything that costs money or opens a PR happens
 * inside the medic sweep, where the controls, the Meter 3 ceiling and the
 * medic's own daily cap gate it.
 *
 * Row lifecycle (HEAL_STATUSES):
 *   observed  — the webhook recorded the error; nothing spent yet
 *   diagnosed — the surgeon ran the diagnosis (spend recorded under
 *               route `medic:surgeon`) and stored it
 *   proposed  — a draft PR exists; proposal_url points at it
 *   failed    — the surgeon could not propose (no git host auth, file not
 *               readable, patch did not apply, PR refused); failure_reason
 *               says exactly why and the diagnosis stays on the row so the
 *               escalation email can carry it
 *   legacy    — rows written by the pre-medic route (they carry a diagnosis
 *               and were never observed by the medic); the surgeon never
 *               takes them, and the backfill below is what names them
 *
 * Idempotent on sentry_id: a Sentry issue is observed ONCE, whatever its
 * later status — a repeated alert for the same issue never creates a second
 * row, so a flapping error cannot spend twice.
 *
 * Serverless rules: no module state; every helper takes the `sql`
 * tagged-template (same DI as lib/medic/store.js).
 */

const HEAL_STATUSES = Object.freeze(['observed', 'diagnosed', 'proposed', 'failed', 'legacy']);

/** The case evidence lists at most this many observed rows. */
const OBSERVED_EVIDENCE_CAP = 10;

async function ensureHealLogTable(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS heal_log (
      id          BIGSERIAL PRIMARY KEY,
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      sentry_id   TEXT,
      repo_name   TEXT,
      error_type  TEXT,
      file_path   TEXT,
      diagnosis   TEXT,
      patch       TEXT,
      confidence  TEXT,
      github_url  TEXT,
      duration_ms INT
    )
  `;
  // Safe migration slot (same shape as usage-ledger.js): the pre-medic table
  // exists in production, so columns are ADDED, never the CREATE edited.
  await sql`ALTER TABLE heal_log ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'observed'`;
  await sql`ALTER TABLE heal_log ADD COLUMN IF NOT EXISTS medic_run_id INTEGER`;
  await sql`ALTER TABLE heal_log ADD COLUMN IF NOT EXISTS proposal_url TEXT`;
  await sql`ALTER TABLE heal_log ADD COLUMN IF NOT EXISTS observed_at TIMESTAMPTZ DEFAULT NOW()`;
  await sql`ALTER TABLE heal_log ADD COLUMN IF NOT EXISTS failure_reason TEXT`;
  await sql`ALTER TABLE heal_log ADD COLUMN IF NOT EXISTS target_json TEXT`;
  // Rows the old route wrote already carry a diagnosis; the new default
  // would read them as a backlog for the surgeon to spend on. Name them.
  // A surgeon write sets diagnosis and status in ONE statement, so no row
  // is ever observed with a diagnosis — the predicate is exact, and the
  // statement is a no-op on every run after the first.
  await sql`UPDATE heal_log SET status = 'legacy' WHERE status = 'observed' AND diagnosis IS NOT NULL`;
  await sql`CREATE INDEX IF NOT EXISTS idx_heal_log_status_observed ON heal_log (status, observed_at)`;
}

/**
 * The extracted Sentry target as the surgeon needs it later. Stored whole
 * (target_json) because the old columns hold only type + file; the message,
 * line, function and frames are what a diagnosis is made from.
 *
 * @typedef {{
 *   sentryIssueId: string, repoName: string|null, errorType: string, message: string,
 *   culprit: string, file: string, lineno: number|null, functionName: string,
 *   frames: Array<{ filename?: string, lineno?: number, function?: string }>,
 *   issueUrl: string, issueTitle: string,
 * }} HealTarget
 */

/**
 * Record an observed production error, once per Sentry issue.
 * @param {Function} sql
 * @param {HealTarget} target
 * @param {{ now?: Date }} [opts]
 * @returns {Promise<{ id: number, created: boolean }>}
 */
async function observeSentryIssue(sql, target, { now = new Date() } = {}) {
  const sentryId = typeof target.sentryIssueId === 'string' ? target.sentryIssueId.trim() : '';
  if (!sentryId) throw new Error('a Sentry issue id is required to observe an error');
  const inserted = await sql`
    INSERT INTO heal_log (sentry_id, repo_name, error_type, file_path, target_json, status, observed_at, created_at)
    SELECT ${sentryId}, ${target.repoName || null}, ${target.errorType || 'Error'}, ${target.file || ''},
           ${JSON.stringify(target)}, 'observed', ${now}, ${now}
    WHERE NOT EXISTS (SELECT 1 FROM heal_log WHERE sentry_id = ${sentryId})
    RETURNING id
  `;
  if (inserted.length > 0) return { id: Number(inserted[0].id), created: true };
  const existing = await sql`
    SELECT id FROM heal_log WHERE sentry_id = ${sentryId} ORDER BY id ASC LIMIT 1
  `;
  if (existing.length === 0) throw new Error('heal_log insert matched nothing and no row exists');
  return { id: Number(existing[0].id), created: false };
}

/** Observed rows, oldest first, capped — the surgeon's work list. */
async function listObserved(sql, { limit }) {
  const n = Number.isInteger(limit) && limit > 0 ? limit : OBSERVED_EVIDENCE_CAP;
  const rows = await sql`
    SELECT id, sentry_id, repo_name, error_type, file_path, target_json, observed_at
    FROM heal_log WHERE status = 'observed'
    ORDER BY observed_at ASC, id ASC LIMIT ${n}
  `;
  return rows.map(publicObservedRow);
}

/** Count + oldest + a capped sample: the errors:production case's evidence. */
async function observedSummary(sql, { sample = OBSERVED_EVIDENCE_CAP } = {}) {
  const totals = await sql`
    SELECT COUNT(*)::int AS observed, MIN(observed_at) AS oldest_observed_at
    FROM heal_log WHERE status = 'observed'
  `;
  const observed = totals.length > 0 ? Number(totals[0].observed) || 0 : 0;
  const oldest = totals.length > 0 && totals[0].oldest_observed_at ? new Date(totals[0].oldest_observed_at) : null;
  const rows = observed > 0 ? await listObserved(sql, { limit: sample }) : [];
  return { observed, oldestObservedAt: oldest, rows };
}

async function markDiagnosed(sql, { id, diagnosis, patch, confidence, medicRunId, durationMs }) {
  await sql`
    UPDATE heal_log
    SET status = 'diagnosed', diagnosis = ${diagnosis}, patch = ${patch || ''},
        confidence = ${confidence || 'LOW'}, medic_run_id = ${medicRunId ?? null},
        duration_ms = ${Number.isFinite(durationMs) ? Math.round(durationMs) : null}
    WHERE id = ${id}
  `;
}

async function markProposed(sql, { id, proposalUrl }) {
  await sql`
    UPDATE heal_log SET status = 'proposed', proposal_url = ${proposalUrl} WHERE id = ${id}
  `;
}

async function markFailed(sql, { id, reason, medicRunId }) {
  await sql`
    UPDATE heal_log
    SET status = 'failed', failure_reason = ${reason},
        medic_run_id = COALESCE(${medicRunId ?? null}, medic_run_id)
    WHERE id = ${id}
  `;
}

/** DB boundary: the row shape the surgeon reads, target parsed or null. */
function publicObservedRow(r) {
  let target = null;
  if (typeof r.target_json === 'string') {
    try {
      target = JSON.parse(r.target_json);
    } catch {
      target = null;
    }
  }
  return {
    id: Number(r.id),
    sentryId: r.sentry_id || '',
    repoName: r.repo_name || null,
    errorType: r.error_type || 'Error',
    filePath: r.file_path || '',
    observedAt: r.observed_at ? new Date(r.observed_at) : null,
    target,
  };
}

module.exports = {
  HEAL_STATUSES,
  OBSERVED_EVIDENCE_CAP,
  ensureHealLogTable,
  observeSentryIssue,
  listObserved,
  observedSummary,
  markDiagnosed,
  markProposed,
  markFailed,
};
