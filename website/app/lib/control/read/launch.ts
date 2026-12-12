/**
 * The launch read model (ADR-015 A18): the latest stored results of the launch jobs and the launch
 * metrics. It reads rows and spends nothing: a poll or a draft only ever happens through its action.
 * A source that cannot be read says so (not_checked) and the other still answers (Doctrine #1).
 */

import { logFailure, notChecked, ok, type ReadResult, type Sql } from "../contracts";
import { LAUNCH_KINDS, normalizePoll } from "../launch-shared";

/* eslint-disable @typescript-eslint/no-require-imports */
const { getLaunchMetrics } = require("@/app/lib/launch-metrics") as {
  getLaunchMetrics: (sql: unknown, opts?: { days?: number }) => Promise<Record<string, unknown>>;
};
/* eslint-enable @typescript-eslint/no-require-imports */

const RECENT_JOBS = 8;

export interface LaunchJob { id: number; kind: string; state: string; storyId: number | null; result: unknown; lastError: string | null; createdAt: string }
export interface LaunchRead { jobs: LaunchJob[]; metrics: ReadResult<Record<string, unknown>> }

export async function readLaunch(sql: Sql): Promise<ReadResult<LaunchRead>> {
  let rows;
  try {
    rows = await sql`SELECT id, kind, state, input, result, last_error, created_at FROM control_jobs
      WHERE kind = ANY(${LAUNCH_KINDS}) ORDER BY id DESC LIMIT ${RECENT_JOBS}`;
  } catch (err) {
    return notChecked(logFailure("launch_jobs_unreadable", err));
  }
  const jobs = rows.map((r) => ({
    id: Number(r.id), kind: String(r.kind), state: String(r.state), storyId: normalizePoll(r.input)?.storyId ?? null, result: r.result ?? null,
    lastError: r.last_error == null ? null : String(r.last_error), createdAt: new Date(String(r.created_at)).toISOString(),
  }));
  let metrics: LaunchRead["metrics"];
  try {
    metrics = ok(await getLaunchMetrics(sql, { days: 14 }));
  } catch (err) {
    metrics = notChecked(logFailure("launch_metrics_unreadable", err));
  }
  return ok({ jobs, metrics });
}
