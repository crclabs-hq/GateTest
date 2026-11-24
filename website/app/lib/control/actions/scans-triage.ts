/**
 * `scan.triage` (ADR-015 6.4, 8.1; package A23). Ruling kept as declared by A05: operator, step-up,
 * effect "spends". It stores ONE `control_jobs` row for the worker tick to drain and answers; the
 * triage never runs inside the request. The job reads one stored scan and makes no AI call and no
 * outside request (jobs/scans-triage.ts), so today it spends nothing: the blast radius says so,
 * and any future AI step here must go through server-spend-guard and the cheapest model first.
 *
 * A repeatable operator action: every run is keyed by a nonce minted when the action applies, so a
 * second run is a second job and never the first one's old result (8.1). The audit id is the chain
 * hash, computed after `apply`, so the nonce is the key's only unique part.
 */

import { randomUUID } from "node:crypto";
import { defineAction, empty, isRecord, logFailure, notChecked, ok, type Validated } from "../contracts";
import { safeUrl } from "../read/scan-redact";
import { isScanId, TRIAGE_ACTION, TRIAGE_KIND } from "../scan-entity-shared";

interface TriageInput { scanId: string }
interface Before { scanId: string; repo: string; status: string }

const FINISHED = ["completed", "failed"];

function validate(input: unknown): Validated<TriageInput> {
  const id = isRecord(input) ? input.scanId : undefined;
  return isScanId(id) ? { ok: true, value: { scanId: id } } : { ok: false, reason: "scanId must be a scan id (letters, digits and _ . : -, up to 80)" };
}

export const scanTriage = defineAction<TriageInput, Before>({
  name: TRIAGE_ACTION,
  rowExpectation: "not-applicable", // an INSERT of a job row
  role: "operator",
  stepUp: true,
  effects: ["spends"],
  validate,
  async load(sql, input) {
    try {
      const rows = await sql`SELECT status, repo_url FROM scans WHERE id = ${input.scanId}`;
      const r = rows[0];
      if (!r) return empty<Before>("no such scan");
      const status = String(r.status);
      if (!FINISHED.includes(status)) return empty<Before>(`only a finished scan can be triaged; this one is ${status}`);
      return ok<Before>({ scanId: input.scanId, repo: safeUrl(r.repo_url), status });
    } catch (err) {
      return notChecked<Before>(logFailure("scan_unreadable_for_triage", err));
    }
  },
  blastRadius: (_i, b) => `queues 1 triage job for scan ${b.scanId} (${b.repo}, ${b.status}); it reads that stored scan only, makes no AI call and no outside request, and writes nothing to the repository`,
  apply(sql, input, _before, actor) {
    const key = `scan-triage:${randomUUID()}`;
    const queued = sql`INSERT INTO control_jobs (kind, dedupe_key, actor, input, max_attempts)
      VALUES (${TRIAGE_KIND}, ${key}, ${actor.login}, ${JSON.stringify(input)}::jsonb, 1)`;
    return { queries: [queued], after: { kind: TRIAGE_KIND, dedupeKey: key, scanId: input.scanId } };
  },
  describe: (i) => `triage scan ${i.scanId}`,
});
