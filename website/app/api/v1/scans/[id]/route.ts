/**
 * Public API — GET /api/v1/scans/:id
 *
 * Returns the current status + (when complete) findings of a scan.
 *
 * Auth: Bearer API key.
 * Tier check: the key must own the scan (api_key_id stored on enqueue).
 *
 * Response shapes by status:
 *
 *   queued / running:
 *     {
 *       id, status: "queued"|"running", url, suite, createdAt,
 *       progress?: { modulesCompleted, modulesTotal }
 *     }
 *
 *   completed:
 *     {
 *       id, status: "completed", url, suite, createdAt, completedAt,
 *       healthScore?: 73,             // (Phase 2 — not wired yet; never on a partial scan)
 *       summary: { errors, warnings, info, modulesRun, durationMs },
 *       findings: [
 *         { module, severity, title, body, file?, line? },
 *         ...
 *       ],
 *       checked: "full" | "partial" | "not_checked",
 *       partial: null | { status: "PARTIAL"|"NOT_CHECKED", ran, intended,
 *                         deferred, seconds, sentence }
 *     }
 *   `status: "completed"` means the scan stopped, not that it covered the
 *   suite. When the scan-time budget cut it short, `checked` is "partial"
 *   (some modules never started) or "not_checked" (none did) and `partial`
 *   carries the numbers and the one sentence every other surface prints;
 *   `findings` then lists only what the modules that ran found, and an empty
 *   list is NOT a pass. `checked: "full"` with `partial: null` is the
 *   unchanged, uncut run (GT-3.12).
 *
 *   not_checked (KI #113 Phase 2 — an `api`-host row the worker could not
 *   execute honestly, e.g. a bare website URL needing an unconfigured
 *   browser runtime; Doctrine #1's third state, never folded into
 *   "completed" with zero findings):
 *     { id, status: "not_checked", url, suite, createdAt, completedAt,
 *       reason: "web-runtime:not-configured", findings: [],
 *       checked: "not_checked", partial: null }
 *
 *   failed:
 *     { id, status: "failed", url, suite, createdAt, error: "..." }
 *
 * 404 if the scan ID doesn't exist or belongs to a different API key.
 */

import { NextRequest, NextResponse } from "next/server";
import { authenticateApiKey, recordApiCall } from "@/app/lib/api-key";
import { getDb } from "@/app/lib/db";
import { customerFailure, customerReason, customerScanSummary } from "@/app/lib/not-checked-copy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, ctx: Ctx) {
  const auth = await authenticateApiKey(req);
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.error, code: "AUTH_FAILED" },
      { status: auth.status }
    );
  }

  const { id } = await ctx.params;
  if (!id || !id.startsWith("scn_")) {
    return NextResponse.json(
      { error: "Invalid scan ID format", code: "BAD_REQUEST" },
      { status: 400 }
    );
  }

  // Look up the row in scan_queue. `triggered_by` carries "api_key:<id>"
  // (written by POST /api/v1/scans via enqueueScan) so ownership is checked
  // on the stored record, not on anything the caller sends. Until KI #113
  // this imported a `getScanByEventId` the store did not export and called
  // it without `sql`, so every lookup threw and every scan was a 404.
  let row: Record<string, unknown> | null = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getScanByEventId } = require("@/app/lib/scan-queue-store") as {
      getScanByEventId: (eventId: string, sql: unknown) => Promise<Record<string, unknown> | null>;
    };
    row = await getScanByEventId(id, getDb());
  } catch (err) {
    console.error(
      `[api/v1/scans/:id] lookup failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return NextResponse.json(
      { error: "Scan lookup unavailable — try again shortly", code: "LOOKUP_UNAVAILABLE" },
      { status: 503, headers: { "Retry-After": "30", "Cache-Control": "no-store" } }
    );
  }

  if (!row) {
    return NextResponse.json(
      { error: "Scan not found", code: "NOT_FOUND" },
      { status: 404 }
    );
  }

  const triggeredBy = String(row.triggered_by || row.triggeredBy || "");
  if (!triggeredBy.endsWith(`:${auth.key.id}`)) {
    // The scan exists but wasn't created by this API key. We hide existence
    // (return 404 not 403) to avoid leaking scan IDs across customers.
    return NextResponse.json(
      { error: "Scan not found", code: "NOT_FOUND" },
      { status: 404 }
    );
  }

  // Map the queue's status lifecycle (queued → running → done | not_checked
  // | failed → dead; see scan-queue-store.js) to the public API's states.
  // `failed` in the queue means "will retry", so it is still "running" to
  // the caller; `dead` is the terminal failure. ONE definition — imported,
  // not re-typed here (Doctrine #4; this table used to be hand-written in
  // this route and had no 'not_checked' entry at all).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { publicStatusFor } = require("@/app/lib/scan-queue-store") as {
    publicStatusFor: (internalStatus: string) => string;
  };
  const internalStatus = String(row.status || "queued").toLowerCase();
  const publicStatus = publicStatusFor(internalStatus);

  const metadata = (row.metadata || {}) as Record<string, unknown>;
  const result = (row.result_json || row.result || {}) as Record<string, unknown>;

  const response: Record<string, unknown> = {
    id,
    status: publicStatus,
    url: metadata.url,
    suite: metadata.suite || "web",
    callbackUrl: metadata.callbackUrl || null,
    createdAt: row.created_at,
    // Attribution as stored (KI #113) — the caller can see which producer
    // and which key the record belongs to.
    host: row.host || null,
    triggeredBy,
  };

  if (publicStatus === "completed") {
    response.completedAt = row.completed_at || row.updated_at;
    // The documented object form passes through field by field (numbers only); the stored text form is the authored line.
    const rawSummary = result.summary;
    response.summary = rawSummary && typeof rawSummary === "object" && !Array.isArray(rawSummary)
      ? Object.fromEntries(["errors", "warnings", "info", "modulesRun", "durationMs"].flatMap((k) => {
          const n = (rawSummary as Record<string, unknown>)[k];
          return typeof n === "number" && Number.isFinite(n) ? [[k, n]] : [];
        }))
      : result.summary ? customerScanSummary(result.summary) : null;
    response.findings = Array.isArray(result.findings) ? result.findings : [];
    // The cut, read from the engine's own verdict stored with the result
    // (engineMeta.gateStatus), through the one function every surface uses.
    // A cut run carries no health score: a grade over modules that never
    // started is a grade for a scan that did not happen.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { partialSummaryOf, checkedOf } = require("@/app/lib/gate-verdict") as {
      partialSummaryOf: (r: unknown) => Record<string, unknown> | null;
      checkedOf: (r: unknown) => "full" | "partial" | "not_checked";
    };
    response.checked = checkedOf(result);
    response.partial = partialSummaryOf(result);
    if (typeof result.healthScore === "number" && response.partial === null) {
      response.healthScore = result.healthScore;
    }
  } else if (publicStatus === "not_checked") {
    // KI #113 Phase 2 / Doctrine #1 third state — the worker recorded WHY it
    // could not execute this row (markNotChecked) rather than marking it
    // done with zero findings. Never present findings/summary here as if a
    // scan had actually run.
    response.completedAt = row.completed_at || row.updated_at;
    response.reason = result.reason ? customerReason(result.reason, undefined, "failed") : null;
    response.findings = [];
    response.summary = null;
    response.checked = "not_checked";
    response.partial = null;
  } else if (publicStatus === "failed") {
    const storedError = result.error || row.last_error || row.error_message;
    response.error = storedError ? customerFailure(storedError) : "Scan failed";
  }

  const reqFormat = (req?.nextUrl?.searchParams?.get?.("format") || "").toLowerCase();
  if (reqFormat && reqFormat !== "json" && reqFormat !== "sarif") {
    return NextResponse.json({ error: "format must be json or sarif", code: "BAD_REQUEST" }, { status: 400 });
  }
  const reqDownload = (req?.nextUrl?.searchParams?.get?.("download") || "").toLowerCase();
  const isSarif = reqFormat === "sarif";
  const isDownload = isSarif || reqDownload === "1" || reqDownload === "true";

  if (isSarif && (publicStatus !== "completed" || response.checked === "not_checked")) {
    return NextResponse.json(
      { error: "SARIF report is only available for completed, checked scans", code: "REPORT_NOT_READY" },
      { status: 409, headers: { "X-GateTest-API-Version": "v1", "Cache-Control": "no-store" } }
    );
  }

  if (publicStatus === "completed" && response.checked !== "not_checked") {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const hooks = require("@/app/lib/scan-evidence-hooks") as {
        recordReportViewed: (s: unknown, o: Record<string, unknown>) => Promise<unknown>;
        recordReportDownloaded: (s: unknown, o: Record<string, unknown>) => Promise<unknown>;
      };
      const baseEv = { actor: `api_key:${auth.key.id}`, scanId: id, channel: "api_v1", target: typeof metadata.url === "string" ? metadata.url : undefined };
      await (isDownload ? hooks.recordReportDownloaded({ getDb }, { ...baseEv, format: isSarif ? "sarif" : "json" }) : hooks.recordReportViewed({ getDb }, baseEv));
    } catch (evErr) { // error-ok — evidence logging must never fail a completed scan response
      console.warn("[api/v1/scans/:id] evidence write failed:", evErr instanceof Error ? evErr.message : String(evErr));
    }
  }

  // Record the API call for rate-limit accounting
  try {
    await recordApiCall({
      apiKeyId: auth.key.id,
      repoUrl: metadata.url as string | undefined,
      tier: metadata.suite as string | undefined,
      statusCode: 200,
    });
  } catch (err) { // error-ok: the customer's response must not depend on our accounting, but a lost rate-limit row is logged, not erased
    console.error(`[api/v1/scans/:id] recordApiCall failed for key ${auth.key.id}:`, err instanceof Error ? err.message : String(err));
  }

  const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "");
  const headers: Record<string, string> = {
    "X-GateTest-API-Version": "v1",
    "Cache-Control": publicStatus === "completed" ? "private, max-age=60" : "no-store",
  };
  if (isSarif) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { buildV1ScanSarif } = require("../../../../../../src/core/scan-evidence-payloads") as {
      buildV1ScanSarif: (scanId: string, res: Record<string, unknown>) => Record<string, unknown>;
    };
    return NextResponse.json(buildV1ScanSarif(id, response), {
      status: 200,
      headers: { ...headers, "Content-Type": "application/sarif+json; charset=utf-8", "Content-Disposition": `attachment; filename="gatetest-${safeId}.sarif.json"` },
    });
  }
  if (isDownload && publicStatus === "completed" && response.checked !== "not_checked") {
    headers["Content-Disposition"] = `attachment; filename="gatetest-${safeId}.json"`;
  }
  return NextResponse.json(response, { status: 200, headers });
}
