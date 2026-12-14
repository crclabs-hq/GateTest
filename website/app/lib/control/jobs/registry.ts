/**
 * The job-handler registry (ADR-015 8.1, A06). A job kind is handled by one
 * function, listed in exactly one owner file beside this one. The registry
 * merges the owner lists and the built-in purge; it is the one answer to
 * "is this kind handled": enqueue refuses an unregistered kind, and a job that
 * is already queued for a kind that is no longer registered is failed with
 * that reason at claim time (jobs.ts failUnregistered), never left to wait.
 *
 * Adding a kind: add its function to the owner's file. This file does not change.
 */

import { EVENT_RETENTION_DAYS, purgeOlderThan } from "../events";
import type { Row } from "../contracts";
import { handlers as community } from "./community";
import { handlers as communityDraft } from "./community-draft";
import { handlers as launch } from "./launch";
import { handlers as scans } from "./scans";

export type JobSql = (strings: TemplateStringsArray, ...values: unknown[]) => PromiseLike<Row[]>;
export interface ClaimedJob { id: number; kind: string; attempt: number; maxAttempts?: number; input: unknown; actor: string }
export type JobHandler = (job: ClaimedJob, ctx: { sql: JobSql }) => Promise<unknown>;

export const OWNERS: Record<string, Record<string, JobHandler>> = { community, "community-draft": communityDraft, scans, launch };

/** The built-in job: keep the outbox and finished jobs to the retention window. */
export const EVENTS_PURGE_KIND = "events_purge";
const builtin: Record<string, JobHandler> = {
  [EVENTS_PURGE_KIND]: async (_job, { sql }) => {
    const events = await purgeOlderThan(sql, EVENT_RETENTION_DAYS);
    if (events.state === "not_checked") throw new Error(events.reason);
    const jobs = await sql`DELETE FROM control_jobs WHERE id IN (
      SELECT id FROM control_jobs WHERE state IN ('done', 'failed') AND finished_at < NOW() - make_interval(days => ${EVENT_RETENTION_DAYS}::int) LIMIT 1000) RETURNING id`;
    return { eventsDeleted: events.data ?? 0, jobsDeleted: jobs.length };
  },
};

/** Every registered kind and its handler. A kind listed by two owners is a defect and throws. */
export function allHandlers(owners: Record<string, Record<string, JobHandler>> = OWNERS): Record<string, JobHandler> {
  const out: Record<string, JobHandler> = {};
  const seen = new Map<string, string>([...Object.keys(builtin)].map((k) => [k, "built-in"]));
  Object.assign(out, builtin);
  for (const [owner, list] of Object.entries(owners)) {
    for (const [kind, fn] of Object.entries(list)) {
      if (seen.has(kind)) throw new Error(`job kind ${kind} is registered by ${owner} and by ${seen.get(kind)}`);
      seen.set(kind, owner);
      out[kind] = fn;
    }
  }
  return out;
}

export const isRegisteredKind = (kind: string): boolean => Object.prototype.hasOwnProperty.call(allHandlers(), kind);
