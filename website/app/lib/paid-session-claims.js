'use strict';
/**
 * Paid-session claims: a paid one-time checkout session authorises a bounded
 * number of runs, recorded in Postgres (paid_session_claims, migration 0003).
 *
 *   kind 'scan'  one scan per session
 *   kind 'fix'   one fix run per session (Scan+Fix and Forensic)
 *
 * claim() is ONE guarded statement, made BEFORE any work starts:
 *     INSERT ... ON CONFLICT (session_id, kind) DO UPDATE ... WHERE <reclaimable>
 * Postgres serialises writers to the same row and re-checks the WHERE on the row
 * they waited for, so of two concurrent requests exactly one gets a row back (the
 * pattern of scan-queue-store.js and support/store.js). A run that ENDS IN A
 * RECORDED FAILURE is release()d and the customer may retry, up to MAX_ATTEMPTS; a
 * completed run stays 'done' and is never claimable again. A run that crashed
 * without recording anything leaves 'running'; it becomes reclaimable only after
 * STALE_RUNNING_SECONDS (longer than any route's maxDuration), so a slow run is
 * never run twice in parallel, and a reclaim counts as an attempt: a run that keeps
 * crashing stops after MAX_ATTEMPTS. A fix run marks 'delivering' just before its
 * first write to the customer's repository; that state is NEVER reclaimed (we cannot
 * know whether the PR exists), it is reported as 'delivery_unconfirmed' for support.
 *
 * Answers are three-state (Doctrine 1): { state: 'won' }, { state: 'refused',
 * reason } or { state: 'not_checked', reason } (schema behind, database down):
 * never a silent "go ahead". No state is held between requests (Forbidden 2).
 */

const { assertSchema } = require('./migrate/require-schema');

const SCHEMA_VERSION = 3;
const KINDS = Object.freeze(['scan', 'fix']);
/** Recorded failures one session may retry through. */
const MAX_ATTEMPTS = 5;
/** Above every route's maxDuration (300 s). */
const STALE_RUNNING_SECONDS = 900;

const notChecked = (err) => ({
  state: 'not_checked',
  reason: err && err.code === 'schema_not_checked' ? 'schema not at the version paid sessions need' : 'claim store unreadable',
});

function checkArgs(sessionId, kind) {
  return typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length < 256 && KINDS.includes(kind);
}

/** Why a claim was not won: read after the guarded statement returned no row. */
function whyNot(row, targetKey) {
  if (!row) return 'unknown';
  if (row.target_key !== targetKey) return 'other_target';
  if (row.status === 'done') return 'already_used';
  if (row.status === 'delivering') return 'delivery_unconfirmed';
  if (row.status === 'running') return row.stale && row.attempts >= MAX_ATTEMPTS ? 'attempts_exhausted' : 'in_progress';
  return 'attempts_exhausted';
}

/**
 * @returns {Promise<{state:'won', attempts:number} | {state:'refused', reason:'already_used'|'in_progress'|'attempts_exhausted'|'delivery_unconfirmed'|'other_target'|'unknown'|'bad_request'} | {state:'not_checked', reason:string}>}
 */
async function claim(sql, { sessionId, kind, targetKey, tier = null }) {
  if (!checkArgs(sessionId, kind) || typeof targetKey !== 'string' || !targetKey) return { state: 'refused', reason: 'bad_request' };
  try {
    await assertSchema(SCHEMA_VERSION);
    const won = await sql`
      INSERT INTO paid_session_claims (session_id, kind, status, attempts, target_key, tier, claimed_at)
      VALUES (${sessionId}, ${kind}, 'running', 1, ${targetKey}, ${tier}, NOW())
      ON CONFLICT (session_id, kind) DO UPDATE
        SET status = 'running', attempts = paid_session_claims.attempts + 1, claimed_at = NOW(), finished_at = NULL
        WHERE paid_session_claims.target_key = EXCLUDED.target_key
          AND paid_session_claims.attempts < ${MAX_ATTEMPTS}::int
          AND (paid_session_claims.status = 'failed'
            OR (paid_session_claims.status = 'running'
                AND paid_session_claims.claimed_at < NOW() - make_interval(secs => ${STALE_RUNNING_SECONDS}::int)))
      RETURNING attempts`;
    if (Array.isArray(won) && won.length > 0) return { state: 'won', attempts: Number(won[0].attempts) };
    const rows = await sql`SELECT status, attempts, target_key,
        (claimed_at < NOW() - make_interval(secs => ${STALE_RUNNING_SECONDS}::int)) AS stale
      FROM paid_session_claims WHERE session_id = ${sessionId} AND kind = ${kind}`;
    return { state: 'refused', reason: whyNot(Array.isArray(rows) ? rows[0] : null, targetKey) };
  } catch (err) { // error-ok: an unreadable claim store authorises nothing; the caller says not checked
    return notChecked(err);
  }
}

/** The run finished and delivered: the claim is spent for good, with the created PR's address when there is one. @returns {Promise<boolean>} true when an open claim was closed */
async function complete(sql, { sessionId, kind, ref = null }) {
  if (!checkArgs(sessionId, kind)) return false;
  try {
    await assertSchema(SCHEMA_VERSION);
    const rows = await sql`UPDATE paid_session_claims SET status = 'done', finished_at = NOW(), delivery_ref = ${ref}
      WHERE session_id = ${sessionId} AND kind = ${kind} AND status IN ('running', 'delivering') RETURNING 1 AS ok`;
    return Array.isArray(rows) && rows.length > 0;
  } catch (err) { // error-ok: the caller logs a claim that could not be closed
    console.error('[paid-session-claims] complete failed:', err && err.message ? err.message : err);
    return false;
  }
}

/**
 * The run ended in a recorded failure: free the claim so the customer can retry.
 * `countAttempt: false` is for a run refused before any work began (no credential,
 * validation): it does not use up one of the MAX_ATTEMPTS.
 */
async function release(sql, { sessionId, kind, countAttempt = true }) {
  if (!checkArgs(sessionId, kind)) return false;
  const back = countAttempt ? 0 : 1;
  try {
    await assertSchema(SCHEMA_VERSION);
    const rows = await sql`UPDATE paid_session_claims
      SET status = 'failed', finished_at = NOW(), attempts = GREATEST(attempts - ${back}::int, 0)
      WHERE session_id = ${sessionId} AND kind = ${kind} AND status IN ('running', 'delivering') RETURNING 1 AS ok`;
    return Array.isArray(rows) && rows.length > 0;
  } catch (err) { // error-ok: an unreleased claim lapses after STALE_RUNNING_SECONDS; the caller logs it
    console.error('[paid-session-claims] release failed:', err && err.message ? err.message : err);
    return false;
  }
}

/**
 * Called just BEFORE the first write to the customer's repository. From here a crash
 * can no longer be told from a delivery, so the claim is never reclaimed.
 * @returns {Promise<boolean>} false when the claim could not be marked (the caller must not write)
 */
async function markDelivering(sql, { sessionId, kind }) {
  if (!checkArgs(sessionId, kind)) return false;
  try {
    await assertSchema(SCHEMA_VERSION);
    const rows = await sql`UPDATE paid_session_claims SET status = 'delivering'
      WHERE session_id = ${sessionId} AND kind = ${kind} AND status = 'running' RETURNING 1 AS ok`;
    return Array.isArray(rows) && rows.length > 0;
  } catch (err) { // error-ok: not marked means the caller refuses to write
    console.error('[paid-session-claims] markDelivering failed:', err && err.message ? err.message : err);
    return false;
  }
}

/** Read-only: { state: 'none' | 'running' | 'delivering' | 'done' | 'failed' } or not_checked. */
async function stateOf(sql, { sessionId, kind }) {
  if (!checkArgs(sessionId, kind)) return { state: 'not_checked', reason: 'bad request' };
  try {
    await assertSchema(SCHEMA_VERSION);
    const rows = await sql`SELECT status, attempts FROM paid_session_claims WHERE session_id = ${sessionId} AND kind = ${kind}`;
    return Array.isArray(rows) && rows.length > 0 ? { state: rows[0].status, attempts: Number(rows[0].attempts) } : { state: 'none' };
  } catch (err) { // error-ok: three-state answer
    return notChecked(err);
  }
}

module.exports = { claim, complete, release, markDelivering, stateOf, SCHEMA_VERSION, MAX_ATTEMPTS, STALE_RUNNING_SECONDS, KINDS };
