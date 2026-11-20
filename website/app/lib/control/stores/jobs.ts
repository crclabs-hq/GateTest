/**
 * control_jobs (ADR-015 8.1, A06): long work an admin action enqueues and the
 * existing worker tick drains. Nothing here runs inside the request that
 * enqueued it, and nothing here is a timer: the tick that already exists calls
 * runJobs().
 *
 * Guarantees, each one a single statement so it holds under concurrent ticks
 * on the Neon driver (no session locks, no multi-statement transaction):
 * - claim: FOR UPDATE SKIP LOCKED, one job per statement; two ticks never both
 *   get one job (a committed claim moves lease_until into the future, which the
 *   loser re-checks against the new row version);
 * - lease: a claimed job holds the row until lease_until; a dead worker's job
 *   is claimable again once the lease lapses ("stale", derived, never stored);
 * - attempts: bounded by max_attempts; the attempt number is the claim token,
 *   so a worker that lost its lease cannot overwrite the newer run's result;
 * - idempotent enqueue: (kind, dedupe_key) is one job whatever its state, and
 *   a handler must be idempotent because a stale job runs again.
 * Every state is readable: queued, running, stale, done, failed.
 */

import { logFailure, empty, notChecked, ok, type ReadResult, type Row } from "../contracts";
import { HANDLER_MS } from "../jobs/limits";
import { allHandlers, isRegisteredKind, EVENTS_PURGE_KIND, type ClaimedJob, type JobHandler, type JobSql } from "../jobs/registry";

export { EVENTS_PURGE_KIND };
export type { ClaimedJob, JobHandler, JobSql };
export type JobState = "queued" | "running" | "stale" | "done" | "failed";

export const DEFAULT_LEASE_SECONDS = 120;
export const DEFAULT_MAX_ATTEMPTS = 3;
const RESULT_MAX_CHARS = 64_000;
const KIND_RE = /^[a-z][a-z0-9_]{0,62}$/;

export interface JobView {
  id: number;
  kind: string;
  state: JobState;
  attempts: number;
  maxAttempts: number;
  actor: string;
  input: unknown;
  result: unknown;
  lastError: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  leaseUntil: string | null;
}
const iso = (v: unknown): string | null => (v ? new Date(String(v)).toISOString() : null);

function view(r: Row): JobView {
  const expired = r.state === "running" && r.lease_until && new Date(String(r.lease_until)).getTime() < Date.now();
  return {
    id: Number(r.id), kind: String(r.kind), state: (expired ? "stale" : String(r.state)) as JobState,
    attempts: Number(r.attempts), maxAttempts: Number(r.max_attempts), actor: String(r.actor),
    input: r.input, result: r.result ?? null, lastError: r.last_error == null ? null : String(r.last_error),
    createdAt: iso(r.created_at) as string, startedAt: iso(r.started_at), finishedAt: iso(r.finished_at), leaseUntil: iso(r.lease_until),
  };
}

/** Enqueue (idempotent on kind + dedupeKey). The outbox row commits in the same statement. */
export async function enqueueJob(
  sql: JobSql,
  j: { kind: string; dedupeKey: string; actor: string; input?: unknown; maxAttempts?: number },
): Promise<ReadResult<{ id: number; duplicate: boolean }>> {
  if (!KIND_RE.test(j.kind)) return notChecked("invalid job kind");
  if (!isRegisteredKind(j.kind)) return notChecked(`no handler registered for job kind ${j.kind}`);
  if (!j.dedupeKey || j.dedupeKey.length > 200) return notChecked("invalid job dedupe key");
  const max = Math.min(Math.max(Math.trunc(j.maxAttempts ?? DEFAULT_MAX_ATTEMPTS) || DEFAULT_MAX_ATTEMPTS, 1), 10);
  const input = JSON.stringify(j.input ?? {});
  try {
    const rows = await sql`
      WITH ins AS (
        INSERT INTO control_jobs (kind, dedupe_key, actor, input, max_attempts)
        VALUES (${j.kind}, ${j.dedupeKey}, ${j.actor}, ${input}::jsonb, ${max}::int)
        ON CONFLICT (kind, dedupe_key) DO NOTHING
        RETURNING id
      ), ev AS (
        INSERT INTO control_events (kind, actor, data)
        SELECT 'job.queued', ${j.actor}::text,jsonb_build_object('id', ins.id, 'job', ${j.kind}::text) FROM ins
      )
      SELECT id, TRUE AS fresh FROM ins
      UNION ALL
      SELECT id, FALSE FROM control_jobs WHERE kind = ${j.kind} AND dedupe_key = ${j.dedupeKey} AND NOT EXISTS (SELECT 1 FROM ins)`;
    const r = rows[0];
    if (r) return ok({ id: Number(r.id), duplicate: r.fresh === false });
    // A concurrent enqueue of the same key committed after this statement's snapshot: the insert did
    // nothing and the fallback read could not see the winner. A new statement can: "already queued".
    const winner = await sql`SELECT id FROM control_jobs WHERE kind = ${j.kind} AND dedupe_key = ${j.dedupeKey}`;
    return winner[0] ? ok({ id: Number(winner[0].id), duplicate: true }) : notChecked("job not stored");
  } catch (err) {
    return notChecked(logFailure("job_not_enqueued", err));
  }
}

/** Jobs whose lease lapsed with no attempt left are failed, not reclaimed. Returns how many. */
export async function failExhausted(sql: JobSql): Promise<ReadResult<number>> {
  try {
    const rows = await sql`
      WITH moved AS (
        UPDATE control_jobs SET state = 'failed', finished_at = NOW(),
               last_error = 'lease expired after ' || attempts::text || ' attempts', lease_until = NULL
        WHERE state = 'running' AND lease_until < NOW() AND attempts >= max_attempts
        RETURNING id, kind
      ), ev AS (
        INSERT INTO control_events (kind, actor, data)
        SELECT 'job.failed', 'system', jsonb_build_object('id', id, 'job', kind) FROM moved
      )
      SELECT id FROM moved`;
    return ok(rows.length);
  } catch (err) {
    return notChecked(logFailure("jobs_not_reaped", err));
  }
}

/** Claim one job of `kinds`: queued and due, or running with an expired lease. One statement. */
export async function claimJob(
  sql: JobSql,
  o: { kinds: string[]; worker: string; leaseSeconds?: number },
): Promise<ReadResult<ClaimedJob>> {
  if (o.kinds.length === 0) return empty("no handler registered");
  const lease = Math.min(Math.max(Math.trunc(o.leaseSeconds ?? DEFAULT_LEASE_SECONDS) || DEFAULT_LEASE_SECONDS, 10), 3600);
  try {
    const rows = await sql`
      WITH next AS (
        SELECT id FROM control_jobs
        WHERE kind = ANY(${o.kinds}::text[]) AND run_after <= NOW() AND attempts < max_attempts
          AND (state = 'queued' OR (state = 'running' AND lease_until < NOW()))
        ORDER BY run_after, id
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE control_jobs j
      SET state = 'running', attempts = j.attempts + 1, worker = ${o.worker},
          lease_until = NOW() + make_interval(secs => ${lease}::int), started_at = NOW(), finished_at = NULL
      FROM next WHERE j.id = next.id
      RETURNING j.id, j.kind, j.attempts, j.max_attempts, j.input, j.actor`;
    const r = rows[0];
    return r ? ok({ id: Number(r.id), kind: String(r.kind), attempt: Number(r.attempts), maxAttempts: Number(r.max_attempts), input: r.input, actor: String(r.actor) }) : empty("no job due");
  } catch (err) {
    return notChecked(logFailure("job_not_claimed", err));
  }
}

/** Refresh the lease of a job this attempt still holds. False when it was taken over. */
export async function extendLease(sql: JobSql, id: number, attempt: number, leaseSeconds = DEFAULT_LEASE_SECONDS): Promise<boolean> {
  try {
    const rows = await sql`UPDATE control_jobs SET lease_until = NOW() + make_interval(secs => ${leaseSeconds}::int)
      WHERE id = ${id} AND state = 'running' AND attempts = ${attempt}::int RETURNING id`;
    return rows.length > 0;
  } catch (err) {
    logFailure("job_lease_not_extended", err);
    return false;
  }
}

const bounded = (v: unknown): string => {
  const s = JSON.stringify(v ?? null);
  return s.length > RESULT_MAX_CHARS ? JSON.stringify({ truncated: true, chars: s.length }) : s;
};

/** Finish the attempt that holds the claim. A stale attempt (reclaimed meanwhile) writes nothing. */
export async function completeJob(sql: JobSql, id: number, attempt: number, result: unknown): Promise<{ updated: boolean; stale: boolean }> {
  const rows = await sql`
    WITH moved AS (
      UPDATE control_jobs SET state = 'done', result = ${bounded(result)}::jsonb, finished_at = NOW(), lease_until = NULL, last_error = NULL
      WHERE id = ${id} AND state = 'running' AND attempts = ${attempt}::int RETURNING id, kind
    ), ev AS (
      INSERT INTO control_events (kind, actor, data) SELECT 'job.done', 'system', jsonb_build_object('id', id, 'job', kind) FROM moved
    )
    SELECT id FROM moved`;
  return { updated: rows.length > 0, stale: rows.length === 0 };
}

/** Fail the attempt: back to queued with a growing delay while attempts remain, else failed. */
export async function failJob(sql: JobSql, id: number, attempt: number, error: unknown): Promise<{ updated: boolean; stale: boolean; final: boolean }> {
  const text = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  const rows = await sql`
    WITH moved AS (
      UPDATE control_jobs
      SET state = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
          last_error = ${text}, lease_until = NULL,
          finished_at = CASE WHEN attempts >= max_attempts THEN NOW() ELSE NULL END,
          run_after = NOW() + make_interval(secs => 30 * attempts)
      WHERE id = ${id} AND state = 'running' AND attempts = ${attempt}::int RETURNING id, kind, state
    ), ev AS (
      INSERT INTO control_events (kind, actor, data) SELECT 'job.' || state, 'system', jsonb_build_object('id', id, 'job', kind) FROM moved
    )
    SELECT id, state FROM moved`;
  return { updated: rows.length > 0, stale: rows.length === 0, final: rows[0]?.state === "failed" };
}

/** One job by id, with the derived `stale` state. */
export async function getJob(sql: JobSql, id: number): Promise<ReadResult<JobView>> {
  try {
    const rows = await sql`SELECT id, kind, state, attempts, max_attempts, actor, input, result, last_error, created_at, started_at, finished_at, lease_until
      FROM control_jobs WHERE id = ${id}`;
    return rows[0] ? ok(view(rows[0])) : empty("no such job");
  } catch (err) {
    return notChecked(logFailure("job_unreadable", err));
  }
}

/** Newest jobs first, bounded; `empty` is a checked "none". */
export async function listJobs(sql: JobSql, limit = 50): Promise<ReadResult<JobView[]>> {
  const n = Math.min(Math.max(Math.trunc(limit) || 50, 1), 200);
  try {
    const rows = await sql`SELECT id, kind, state, attempts, max_attempts, actor, input, result, last_error, created_at, started_at, finished_at, lease_until
      FROM control_jobs ORDER BY id DESC LIMIT ${n}`;
    return rows.length === 0 ? empty("no jobs") : ok(rows.map(view));
  } catch (err) {
    return notChecked(logFailure("jobs_unreadable", err));
  }
}

/** Hourly dedupe key for the purge job: one purge per hour, whichever tick enqueues it. */
export const purgeKey = (now = new Date()): string => now.toISOString().slice(0, 13);

/** Queued or stale jobs whose kind has no handler fail with that reason: a problem an operator reads, not a silent wait. */
export async function failUnregistered(sql: JobSql, kinds: string[]): Promise<ReadResult<number>> {
  try {
    const rows = await sql`
      WITH moved AS (
        UPDATE control_jobs SET state = 'failed', finished_at = NOW(), lease_until = NULL,
               last_error = 'no handler registered for job kind ' || kind
        WHERE NOT (kind = ANY(${kinds}::text[])) AND (state = 'queued' OR (state = 'running' AND lease_until < NOW()))
        RETURNING id, kind
      ), ev AS (
        INSERT INTO control_events (kind, actor, data) SELECT 'job.failed', 'system', jsonb_build_object('id', id, 'job', kind) FROM moved
      )
      SELECT id FROM moved`;
    return ok(rows.length);
  } catch (err) {
    return notChecked(logFailure("jobs_unregistered_not_checked", err));
  }
}

const TIMED_OUT = Symbol("handler timed out");
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(TIMED_OUT), ms); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface DrainResult { ran: number; failed: number; reaped: number; unhandled: number; timedOut: number }

/**
 * Drain up to `maxJobs` jobs inside `budgetMs` (checked between jobs). Called by the worker tick;
 * never throws. With no registered handler nothing is claimed.
 */
export async function runJobs(
  sql: JobSql,
  handlers: Record<string, JobHandler> = allHandlers(),
  o: { worker: string; maxJobs?: number; budgetMs?: number; handlerMs?: number; leaseSeconds?: number; now?: () => number },
): Promise<ReadResult<DrainResult>> {
  const now = o.now ?? Date.now;
  const deadline = now() + (o.budgetMs ?? 20_000);
  const reaped = await failExhausted(sql);
  if (reaped.state === "not_checked") return notChecked(reaped.reason as string);
  const kinds = Object.keys(handlers);
  const unhandled = await failUnregistered(sql, kinds);
  if (unhandled.state === "not_checked") return notChecked(unhandled.reason as string);
  const out: DrainResult = { ran: 0, failed: 0, reaped: reaped.data ?? 0, unhandled: unhandled.data ?? 0, timedOut: 0 };
  for (let i = 0; i < (o.maxJobs ?? 3) && now() < deadline; i++) {
    const c = await claimJob(sql, { kinds, worker: o.worker, leaseSeconds: o.leaseSeconds });
    if (c.state === "not_checked") return notChecked(c.reason as string);
    if (c.state === "empty" || !c.data) break;
    try {
      const result = await withTimeout(handlers[c.data.kind](c.data, { sql }), o.handlerMs ?? HANDLER_MS);
      await completeJob(sql, c.data.id, c.data.attempt, result);
      out.ran++;
    } catch (err) {
      // A handler that overran is no longer awaited and its job is failed with "timeout".
      if (err === TIMED_OUT) out.timedOut++;
      try { await failJob(sql, c.data.id, c.data.attempt, err === TIMED_OUT ? new Error("timeout") : err); } catch (e) { logFailure("job_not_failed", e); } // error-ok — lease expiry reclaims it
      out.failed++;
    }
  }
  return ok(out);
}
