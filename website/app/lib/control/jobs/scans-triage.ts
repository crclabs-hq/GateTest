/**
 * The `scan_triage` job (ADR-015 8.1, A23). It reads ONE stored scan row and summarises it with
 * the pure triage in ../scan-triage. It makes no outbound call and no AI call, so it spends
 * nothing; it writes only its own job's result, so a stale job that runs again does the same read.
 * A scan that is missing, or holds no module list, fails the job with a plain sentence.
 */

import { isRecord } from "../contracts";
import { triageOf } from "../scan-triage";
import { isScanId } from "../scan-entity-shared";
import type { JobHandler } from "./registry";

/* eslint-disable @typescript-eslint/no-require-imports */
const { storedGradeWithheldOf } = require("@/app/lib/gate-verdict") as {
  storedGradeWithheldOf: (r: { status?: string; score?: number | null; results?: unknown }) => "PARTIAL" | "NOT_CHECKED" | "REPORT_ONLY" | null;
};
/* eslint-enable @typescript-eslint/no-require-imports */

export const scanTriageHandler: JobHandler = async (job, { sql }) => {
  const scanId = isRecord(job.input) ? job.input.scanId : undefined;
  if (!isScanId(scanId)) throw new Error("the job input names no scan");
  const rows = await sql`SELECT status, tier, score, results FROM scans WHERE id = ${scanId}`;
  const r = rows[0];
  if (!r) throw new Error("that scan no longer exists");
  const status = String(r.status);
  const withheld = storedGradeWithheldOf({ status, score: r.score == null ? null : Number(r.score), results: r.results });
  return triageOf(scanId, { status, tier: String(r.tier), withheld, results: r.results }, new Date());
};
