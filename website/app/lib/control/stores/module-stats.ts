/**
 * module_stats store (ADR-008 2.3): one row per (scan_id, module); p50/p99
 * are computed in SQL with percentile_cont on read.
 */

import { guarded, type Persistence, type Sql, type StoreDeps } from "./migrate-contract";

export interface ModuleSample {
  name: string;
  duration?: number;
  issues?: number;
  status?: string;
  error?: unknown;
}
export interface ModuleLatency {
  module: string;
  samples: number;
  p50_ms: number;
  p99_ms: number;
  findings: number;
  errors: number;
}

const MAX_MODULES = 500;

export async function record(
  sql: Sql | null | undefined,
  scanId: string,
  perModule: ModuleSample[],
  deps?: StoreDeps & { now?: Date },
): Promise<Persistence> {
  const rows = (Array.isArray(perModule) ? perModule : []).filter((m) => m && typeof m.name === "string" && m.name).slice(0, MAX_MODULES);
  if (!scanId || rows.length === 0) return { state: "not_checked", reason: "no module results to record" };
  const num = (v: unknown) => Math.max(0, Math.round(Number(v) || 0));
  const r = await guarded(sql, deps, "module_stats record", async () => {
    await sql!`
      INSERT INTO module_stats (scan_id, module, duration_ms, findings, errors, created_at)
      SELECT ${scanId}, t.m, t.d, t.f, t.e, ${(deps?.now ?? new Date()).toISOString()}::timestamptz
      FROM unnest(${rows.map((m) => m.name)}::text[], ${rows.map((m) => num(m.duration))}::int[],
                  ${rows.map((m) => num(m.issues))}::int[],
                  ${rows.map((m) => (m.error || m.status === "error" ? 1 : 0))}::int[]) AS t(m, d, f, e)
      ON CONFLICT (scan_id, module) DO NOTHING
    `;
  });
  return r.persistence;
}

export async function latency(
  sql: Sql | null | undefined,
  q: { days?: number; limit?: number; offset?: number } = {},
  deps?: StoreDeps & { now?: Date },
): Promise<{ persistence: Persistence; modules: ModuleLatency[] }> {
  const days = Math.min(Math.max(Math.trunc(q.days ?? 30), 1), 365);
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 200), 1), 500);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  const since = new Date((deps?.now ?? new Date()).getTime() - days * 86_400_000).toISOString();
  const r = await guarded(sql, deps, "module_stats latency", async () => {
    return (await sql!`
      SELECT module,
             count(*)::int AS samples,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS p50_ms,
             percentile_cont(0.99) WITHIN GROUP (ORDER BY duration_ms) AS p99_ms,
             sum(findings)::int AS findings,
             sum(errors)::int AS errors
      FROM module_stats
      WHERE created_at >= ${since}::timestamptz
      GROUP BY module
      ORDER BY module
      LIMIT ${limit} OFFSET ${offset}
    `) as ModuleLatency[];
  });
  return { persistence: r.persistence, modules: (r.value ?? []).map((m) => ({ ...m, p50_ms: Number(m.p50_ms), p99_ms: Number(m.p99_ms) })) };
}
