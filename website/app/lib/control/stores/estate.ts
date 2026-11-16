/**
 * estate_scan_runs / estate_findings store (ADR-008 2.3, ADR-004 3.1).
 *
 * The fingerprint is the ADR-004 cross-scanner key
 * `<scanner>/<ruleId>@<repo>::<fingerprint>`; the last part is
 * `src/core/baseline.js` `fingerprint(...)`, supplied by the caller so no
 * third normalisation is written here (Doctrine 4).
 *
 * Writers never throw: every function returns `persistence`.
 */

import { guarded, type Persistence, type Sql, type StoreDeps } from "./migrate-contract";

export type FindingState = "open" | "disputed" | "fixed" | "not_reproduced";
export type RunState = "ok" | "partial" | "not_checked";

export interface RunInput {
  source: "fleet" | "crawl" | "mutual";
  platform: string;
  repo: string;
  sha?: string | null;
  state: RunState;
  /** True only when every module that could raise a finding ran to the end. */
  complete: boolean;
  findingsTotal?: number;
  modulesRun?: number | null;
  durationMs?: number | null;
  detail?: Record<string, unknown>;
}

export interface FindingInput {
  fingerprint: string;
  ruleId: string;
  file?: string | null;
  line?: number | null;
  severity?: string;
}

export interface FindingRow {
  fingerprint: string;
  platform: string;
  repo: string;
  sha: string | null;
  rule_id: string;
  file: string | null;
  line: number | null;
  severity: string;
  state: FindingState;
  first_seen: string;
  last_seen: string;
  issue_url: string | null;
  dispute_reason: string | null;
}

type Deps = StoreDeps & { now?: Date };

/** ADR-004 3.1: `<scanner>/<ruleId>@<repo>::<fingerprint>`. */
export function findingKey(scanner: string, ruleId: string, repo: string, fingerprint: string): string {
  return `${scanner}/${ruleId}@${repo}::${fingerprint}`;
}

export async function recordRun(
  sql: Sql | null | undefined,
  run: RunInput,
  deps?: Deps,
): Promise<{ persistence: Persistence; runId: number | null }> {
  const detail = JSON.stringify(run.detail ?? {});
  const r = await guarded(sql, deps, "estate recordRun", async () => {
    const rows = (await sql!`
      INSERT INTO estate_scan_runs
        (source, platform, repo, sha, state, complete, findings_total, modules_run, duration_ms, detail, created_at)
      VALUES (${run.source}, ${run.platform}, ${run.repo}, ${run.sha ?? null}, ${run.state}, ${run.complete},
              ${run.findingsTotal ?? 0}, ${run.modulesRun ?? null}, ${run.durationMs ?? null}, ${detail}::jsonb,
              ${(deps?.now ?? new Date()).toISOString()})
      RETURNING id
    `) as Array<{ id: number | string }>;
    return Number(rows[0].id);
  });
  return { persistence: r.persistence, runId: r.value ?? null };
}

/**
 * Upsert one run's findings by fingerprint. A fingerprint already stored gets
 * last_seen updated (no duplicate); a `fixed` / `not_reproduced` one that
 * reappears is reopened; `disputed` stays disputed. When `complete` is true,
 * every `open` finding of the same (platform, repo) that this run did not see
 * becomes `not_reproduced`. An incomplete run never clears anything: absence
 * from a run that did not finish is "not checked", not "fixed".
 */
export async function upsertFindings(
  sql: Sql | null | undefined,
  args: { platform: string; repo: string; sha?: string | null; runId: number | null; complete: boolean; findings: FindingInput[] },
  deps?: Deps,
): Promise<{ persistence: Persistence; upserted: number; notReproduced: number | "not_checked" }> {
  const byFp = new Map<string, FindingInput>();
  for (const f of args.findings.slice(0, 5000)) byFp.set(f.fingerprint, f);
  const list = [...byFp.values()];
  const now = (deps?.now ?? new Date()).toISOString();
  const r = await guarded(sql, deps, "estate upsertFindings", async () => {
    if (list.length > 0) {
      await sql!`
        INSERT INTO estate_findings
          (fingerprint, platform, repo, sha, rule_id, file, line, severity, state, first_seen, last_seen, last_run_id)
        SELECT t.fp, ${args.platform}, ${args.repo}, ${args.sha ?? null}, t.rid, t.f, t.l, t.sev, 'open', ${now}::timestamptz, ${now}::timestamptz, ${args.runId}
        FROM unnest(${list.map((f) => f.fingerprint)}::text[], ${list.map((f) => f.ruleId)}::text[],
                    ${list.map((f) => f.file ?? null)}::text[], ${list.map((f) => f.line ?? null)}::int[],
                    ${list.map((f) => f.severity ?? "warning")}::text[]) AS t(fp, rid, f, l, sev)
        ON CONFLICT (fingerprint) DO UPDATE SET
          last_seen = EXCLUDED.last_seen, sha = EXCLUDED.sha, line = EXCLUDED.line,
          severity = EXCLUDED.severity, last_run_id = EXCLUDED.last_run_id,
          state = CASE WHEN estate_findings.state IN ('fixed', 'not_reproduced') THEN 'open' ELSE estate_findings.state END
      `;
    }
    if (!args.complete) return "not_checked" as const;
    const cleared = (await sql!`
      UPDATE estate_findings SET state = 'not_reproduced'
      WHERE platform = ${args.platform} AND repo = ${args.repo} AND state = 'open'
        AND NOT (fingerprint = ANY(${list.map((f) => f.fingerprint)}::text[]))
      RETURNING fingerprint
    `) as unknown[];
    return cleared.length;
  });
  return { persistence: r.persistence, upserted: r.value === undefined ? 0 : list.length, notReproduced: r.value ?? "not_checked" };
}

export async function listFindings(
  sql: Sql | null | undefined,
  q: { platform?: string; repo?: string; state?: FindingState; limit?: number; offset?: number } = {},
  deps?: Deps,
): Promise<{ persistence: Persistence; findings: FindingRow[]; hasMore: boolean; nextOffset: number | null }> {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50), 1), 200);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  const r = await guarded(sql, deps, "estate listFindings", async () => {
    return (await sql!`
      SELECT fingerprint, platform, repo, sha, rule_id, file, line, severity, state, first_seen, last_seen, issue_url, dispute_reason
      FROM estate_findings
      WHERE (${q.platform ?? null}::text IS NULL OR platform = ${q.platform ?? null})
        AND (${q.repo ?? null}::text IS NULL OR repo = ${q.repo ?? null})
        AND (${q.state ?? null}::text IS NULL OR state = ${q.state ?? null})
      ORDER BY last_seen DESC, fingerprint
      LIMIT ${limit + 1} OFFSET ${offset}
    `) as FindingRow[];
  });
  const rows = r.value ?? [];
  const hasMore = rows.length > limit;
  return { persistence: r.persistence, findings: rows.slice(0, limit), hasMore, nextOffset: hasMore ? offset + limit : null };
}
