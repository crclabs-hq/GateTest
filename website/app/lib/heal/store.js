'use strict';
/**
 * heal_log — the ONE definition of the medic's intake table (Doctrine #4).
 * Required by every writer: the Sentry webhook
 * (website/app/api/heal/sentry-webhook/route.ts), which OBSERVES a
 * production error; the medic surgeon rung (website/app/lib/medic/
 * surgeon.js), which diagnoses it under the medic's budgets and proposes a
 * draft PR; and the medic fixer rung (website/app/lib/medic/fixer.js),
 * which observes AND treats a red merge-gate run on main the same way.
 *
 * Two kinds of row, one table (KI #119 rung a part 2, HEAL_KINDS):
 *   kind 'sentry'  source_id = the Sentry issue id (sentry_id keeps it too,
 *                  for the old readers)
 *   kind 'ci'      source_id = the Gluecron workflow-run id
 * `kind` + `source_id` is the dedupe key: an intake is observed ONCE per
 * source, whatever its later status. Every reader filters on `kind`, so
 * the surgeon never takes a ci row and the fixer never takes a sentry row
 * — one table, two work lists, no second definition of the lifecycle.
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
 * Idempotent on (kind, source_id): a source is observed ONCE, whatever its
 * later status — a repeated alert for the same issue, or the same red run
 * on the next sweep, never creates a second row, so nothing spends twice.
 *
 * Serverless rules: no module state; every helper takes the `sql`
 * tagged-template (same DI as lib/medic/store.js).
 */

const HEAL_STATUSES = Object.freeze(['observed', 'diagnosed', 'proposed', 'failed', 'legacy']);

/** Row kinds — ONE definition; every work-list read names one. */
const HEAL_KIND_SENTRY = 'sentry';
const HEAL_KIND_CI = 'ci';
const HEAL_KINDS = Object.freeze([HEAL_KIND_SENTRY, HEAL_KIND_CI]);

function assertKind(kind) {
  if (!HEAL_KINDS.includes(kind)) throw new Error(`heal_log kind is required and must be one of ${HEAL_KINDS.join(', ')}, got ${kind}`);
  return kind;
}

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
  // Rung a part 2: the kind of the row and its dedupe key. Every row before
  // this column is a Sentry row (the only writer until now), so the default
  // names them; source_id is backfilled from sentry_id once and the
  // statement is a no-op on every later run.
  await sql`ALTER TABLE heal_log ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'sentry'`;
  await sql`ALTER TABLE heal_log ADD COLUMN IF NOT EXISTS source_id TEXT`;
  await sql`UPDATE heal_log SET source_id = sentry_id WHERE source_id IS NULL AND sentry_id IS NOT NULL`;
  await sql`CREATE INDEX IF NOT EXISTS idx_heal_log_kind_source ON heal_log (kind, source_id)`;
  return ensureUniqueSourceIndex(sql);
}

/**
 * The (kind, source_id) UNIQUE index that makes `observe`'s idempotence a
 * database fact (review of PR 6965, H2) — created only when the rows carry
 * no duplicate key: the legacy Sentry rows were deduped by application
 * code, so a duplicate pair may exist, and CREATE UNIQUE INDEX over one
 * would throw and take the sweep down with it. Measured first, every run;
 * skipped (with the count) while duplicates exist; a refusal from the
 * database is reported, never thrown. The answer is informational: the
 * medic keeps running either way.
 * @returns {Promise<{ duplicateKeys: number|null, uniqueIndex: string }>}
 */
async function ensureUniqueSourceIndex(sql) {
  let duplicateKeys;
  try {
    const rows = await sql`
      SELECT COUNT(*)::int AS duplicates FROM (SELECT kind, source_id FROM heal_log WHERE source_id IS NOT NULL GROUP BY kind, source_id HAVING COUNT(*) > 1) d
    `;
    duplicateKeys = rows.length > 0 ? Number(rows[0].duplicates) || 0 : 0;
  } catch (err) {
    return { duplicateKeys: null, uniqueIndex: `refused: duplicates not measurable: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (duplicateKeys > 0) {
    return { duplicateKeys, uniqueIndex: `skipped: ${duplicateKeys} duplicate (kind, source_id) key(s) among the rows — review them before the index can exist` };
  }
  try {
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_heal_log_kind_source_unique ON heal_log (kind, source_id) WHERE source_id IS NOT NULL`;
  } catch (err) {
    return { duplicateKeys, uniqueIndex: `refused: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { duplicateKeys, uniqueIndex: 'ensured' };
}

/** Postgres unique_violation — the one error `observe` reads as "the row exists". */
const UNIQUE_VIOLATION = '23505';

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
 * Record an intake once per (kind, source_id) — the ONE insert. Returns the
 * row id, whether this call created it, and the existing row's state when
 * it did not (the caller decides whether an already-treated source is
 * anything to act on).
 * @returns {Promise<{ id: number, created: boolean, status: string, proposalUrl: string|null, failureReason: string|null }>}
 */
async function observe(sql, { kind, sourceId, sentryId = null, repoName, errorType, filePath, target }, { now = new Date() } = {}) {
  assertKind(kind);
  const key = typeof sourceId === 'string' ? sourceId.trim() : '';
  if (!key) throw new Error(`a source id is required to observe a ${kind} intake`);
  let inserted = [];
  try {
    inserted = await sql`
      INSERT INTO heal_log (kind, source_id, sentry_id, repo_name, error_type, file_path, target_json, status, observed_at, created_at)
      SELECT ${kind}, ${key}, ${sentryId}, ${repoName || null}, ${errorType || 'Error'}, ${filePath || ''},
             ${JSON.stringify(target ?? null)}, 'observed', ${now}, ${now}
      WHERE NOT EXISTS (SELECT 1 FROM heal_log WHERE kind = ${kind} AND source_id = ${key})
      RETURNING id
    `;
  } catch (err) {
    // Two sweeps racing past the NOT EXISTS: the unique index (H2) refuses
    // the second insert, and that refusal means "the row exists" — read it.
    // Any other error is the database's and is not swallowed.
    if (!err || err.code !== UNIQUE_VIOLATION) throw err;
  }
  if (inserted.length > 0) return { id: Number(inserted[0].id), created: true, status: 'observed', proposalUrl: null, failureReason: null };
  const existing = await sql`
    SELECT id, status, proposal_url, failure_reason FROM heal_log
    WHERE kind = ${kind} AND source_id = ${key} ORDER BY id ASC LIMIT 1
  `;
  if (existing.length === 0) throw new Error('heal_log insert matched nothing and no row exists');
  return {
    id: Number(existing[0].id),
    created: false,
    status: existing[0].status || 'observed',
    proposalUrl: existing[0].proposal_url || null,
    failureReason: existing[0].failure_reason || null,
  };
}

/**
 * Record an observed production error, once per Sentry issue.
 * @param {Function} sql
 * @param {HealTarget} target
 * @param {{ now?: Date }} [opts]
 * @returns {Promise<{ id: number, created: boolean }>}
 */
async function observeSentryIssue(sql, target, opts = {}) {
  const sentryId = typeof target.sentryIssueId === 'string' ? target.sentryIssueId.trim() : '';
  if (!sentryId) throw new Error('a Sentry issue id is required to observe an error');
  const { id, created } = await observe(sql, {
    kind: HEAL_KIND_SENTRY,
    sourceId: sentryId,
    sentryId,
    repoName: target.repoName,
    errorType: target.errorType,
    filePath: target.file,
    target,
  }, opts);
  return { id, created };
}

/**
 * Record a red merge-gate run, once per Gluecron run id (the fixer rung's
 * intake — the probe found it, the fixer records it before spending).
 * @param {Function} sql
 * @param {{ runId: string, runNumber: number|null, repoName: string, target: object }} run
 * @param {{ now?: Date }} [opts]
 */
function observeCiRun(sql, { runId, repoName, target }, opts = {}) {
  return observe(sql, {
    kind: HEAL_KIND_CI,
    sourceId: runId,
    repoName,
    errorType: 'merge gate red',
    filePath: '',
    target,
  }, opts);
}

/** Observed rows of one kind, oldest first, capped — a rung's work list. */
async function listObserved(sql, { limit, kind } = {}) {
  assertKind(kind);
  const n = Number.isInteger(limit) && limit > 0 ? limit : OBSERVED_EVIDENCE_CAP;
  const rows = await sql`
    SELECT id, kind, source_id, sentry_id, repo_name, error_type, file_path, target_json, observed_at
    FROM heal_log WHERE status = 'observed' AND kind = ${kind}
    ORDER BY observed_at ASC, id ASC LIMIT ${n}
  `;
  return rows.map(publicObservedRow);
}

/** Count + oldest + a capped sample of one kind: a case's evidence. */
async function observedSummary(sql, { sample = OBSERVED_EVIDENCE_CAP, kind } = {}) {
  assertKind(kind);
  const totals = await sql`
    SELECT COUNT(*)::int AS observed, MIN(observed_at) AS oldest_observed_at
    FROM heal_log WHERE status = 'observed' AND kind = ${kind}
  `;
  const observed = totals.length > 0 ? Number(totals[0].observed) || 0 : 0;
  const oldest = totals.length > 0 && totals[0].oldest_observed_at ? new Date(totals[0].oldest_observed_at) : null;
  const rows = observed > 0 ? await listObserved(sql, { limit: sample, kind }) : [];
  return { observed, oldestObservedAt: oldest, rows };
}

/**
 * The diagnosis onto the row. `filePath`, when given, is the repository
 * path the diagnosis targets (a ci row is observed before its file is
 * known); absent, the stored path stays.
 */
async function markDiagnosed(sql, { id, diagnosis, patch, confidence, medicRunId, durationMs, filePath }) {
  await sql`
    UPDATE heal_log
    SET status = 'diagnosed', diagnosis = ${diagnosis}, patch = ${patch || ''},
        confidence = ${confidence || 'LOW'}, medic_run_id = ${medicRunId ?? null},
        duration_ms = ${Number.isFinite(durationMs) ? Math.round(durationMs) : null},
        file_path = COALESCE(${typeof filePath === 'string' && filePath ? filePath : null}, file_path)
    WHERE id = ${id}
  `;
}

/** The draft PR exists; a failure reason left by an earlier, re-treated attempt (H3) is cleared. */
async function markProposed(sql, { id, proposalUrl }) {
  await sql`
    UPDATE heal_log SET status = 'proposed', proposal_url = ${proposalUrl}, failure_reason = NULL WHERE id = ${id}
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
    kind: r.kind || HEAL_KIND_SENTRY,
    sourceId: r.source_id || r.sentry_id || '',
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
  HEAL_KINDS,
  HEAL_KIND_SENTRY,
  HEAL_KIND_CI,
  OBSERVED_EVIDENCE_CAP,
  ensureHealLogTable,
  observe,
  observeSentryIssue,
  observeCiRun,
  listObserved,
  observedSummary,
  markDiagnosed,
  markProposed,
  markFailed,
};
