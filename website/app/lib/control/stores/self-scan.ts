/**
 * self_scan_runs store: the durable self-scan history that replaces the
 * in-memory `_history` of lib/self-scan-status.js. That file keeps its public
 * API and falls back to memory only when this store says not_checked.
 */

import { guarded, type Persistence, type Sql, type StoreDeps } from "./migrate-contract";

export interface SelfScanRun {
  gateStatus: "PASSED" | "BLOCKED";
  errorCount: number;
  warningCount: number;
  modulesPassedCount: number;
  modulesTotalCount: number;
  scannedAt: string;
  commitSha: string;
  /** epoch ms when the publish was accepted */
  receivedAt: number;
}

interface Row {
  gate_status: "PASSED" | "BLOCKED";
  error_count: number;
  warning_count: number;
  modules_passed_count: number;
  modules_total_count: number;
  scanned_at: string | Date;
  commit_sha: string;
  received_at: string | Date;
}

export const HISTORY_MAX = 200;

const toRun = (r: Row): SelfScanRun => ({
  gateStatus: r.gate_status,
  errorCount: Number(r.error_count),
  warningCount: Number(r.warning_count),
  modulesPassedCount: Number(r.modules_passed_count),
  modulesTotalCount: Number(r.modules_total_count),
  scannedAt: new Date(r.scanned_at).toISOString(),
  commitSha: r.commit_sha,
  receivedAt: new Date(r.received_at).getTime(),
});

export async function record(sql: Sql | null | undefined, run: SelfScanRun, deps?: StoreDeps): Promise<Persistence> {
  const r = await guarded(sql, deps, "self_scan record", async () => {
    await sql!`
      INSERT INTO self_scan_runs
        (gate_status, error_count, warning_count, modules_passed_count, modules_total_count, scanned_at, commit_sha, received_at)
      VALUES (${run.gateStatus}, ${run.errorCount}, ${run.warningCount}, ${run.modulesPassedCount},
              ${run.modulesTotalCount}, ${run.scannedAt}::timestamptz, ${run.commitSha},
              ${new Date(run.receivedAt).toISOString()}::timestamptz)
    `;
  });
  return r.persistence;
}

/** Newest scan first (by the payload's scannedAt, so a replay cannot reorder it), bounded. */
export async function history(
  sql: Sql | null | undefined,
  limit = 30,
  deps?: StoreDeps,
): Promise<{ persistence: Persistence; runs: SelfScanRun[] }> {
  const n = Math.min(Math.max(Math.trunc(limit), 1), HISTORY_MAX);
  const r = await guarded(sql, deps, "self_scan history", async () => {
    return (await sql!`
      SELECT gate_status, error_count, warning_count, modules_passed_count, modules_total_count, scanned_at, commit_sha, received_at
      FROM self_scan_runs ORDER BY scanned_at DESC, received_at DESC, id DESC LIMIT ${n}
    `) as Row[];
  });
  return { persistence: r.persistence, runs: (r.value ?? []).map(toRun) };
}

export async function latest(
  sql: Sql | null | undefined,
  deps?: StoreDeps,
): Promise<{ persistence: Persistence; run: SelfScanRun | null }> {
  const h = await history(sql, 1, deps);
  return { persistence: h.persistence, run: h.runs[0] ?? null };
}
