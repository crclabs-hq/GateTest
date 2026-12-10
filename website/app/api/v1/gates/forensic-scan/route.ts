/**
 * Public API — POST /api/v1/gates/forensic-scan
 *
 * Authenticated. Enqueues a forensic scan of a git repository (stubbed,
 * hollow and swallowed-error code) and answers at once. The scan never runs
 * in this request: the row lands in scan_queue (host 'api') and the worker
 * tick runs it (stateless control plane, CLAUDE.md section 6).
 *
 *   Authorization: Bearer gt_live_<key>   (or X-API-Key)
 *   Body: { "repo_url": "https://github.com/owner/repo", "ref"?: "main" }
 *
 *   202 { id, status: "queued", poll_url, modules }
 *   400 invalid input | 401 auth | 403 revoked | 429 rate limit | 503 not queued
 *
 * The module list ('forensicStub', 'errorSwallow') rides in the row's
 * `metadata.modules`; no schema change. Poll with GET /api/v1/scans/:id
 * (`poll_url`), which scopes the row to the calling key.
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import crypto from "crypto";
import { authenticateApiKey, checkRateLimit, recordApiCall } from "@/app/lib/api-key";
import { getDb } from "@/app/lib/db";
import { FORENSIC_MODULES, FORENSIC_SUITE, parseForensicRequest } from "@/app/lib/forensic-scan";
const { placeholderSha } = require("@/app/lib/placeholder-sha") as { placeholderSha: (input: string) => string };

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30; // Quick handoff; the scan runs in the worker.
const MAX_BODY_BYTES = 16 * 1024;

const NO_STORE = { "Cache-Control": "no-store", "X-GateTest-API-Version": "v1" };

function fail(status: number, error: string, code: string, headers: Record<string, string> = {}) {
  return NextResponse.json({ error, code }, { status, headers: { ...NO_STORE, ...headers } });
}

async function audit(apiKeyId: string, repoUrl: string | undefined, statusCode: number) {
  try {
    await recordApiCall({ apiKeyId, repoUrl, tier: FORENSIC_SUITE, statusCode });
  } catch (err) { // error-ok: the answer must not depend on accounting, but a lost row is logged, not erased
    console.error(`[api/v1/gates/forensic-scan] recordApiCall failed for key ${apiKeyId}:`, err instanceof Error ? err.message : String(err));
  }
}

export async function POST(req: NextRequest) {
  const auth = await authenticateApiKey(req);
  if (!auth.ok) return fail(auth.status, auth.error, "AUTH_FAILED");
  const key = auth.key;

  const rl = await checkRateLimit(key);
  if (rl) {
    await audit(String(key.id), undefined, rl.status);
    return fail(rl.status, rl.error, "RATE_LIMITED", { "Retry-After": "300" });
  }

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    await audit(String(key.id), undefined, read.status);
    return read.status === 413
      ? fail(413, "Request body too large", "PAYLOAD_TOO_LARGE")
      : fail(400, "Invalid JSON body", "BAD_REQUEST");
  }
  const body = read.body;
  const parsed = parseForensicRequest(body);
  if (!parsed.ok) {
    await audit(String(key.id), undefined, 400);
    return fail(400, parsed.error, "BAD_REQUEST");
  }

  const scanId = `scn_${crypto.randomBytes(9).toString("hex")}`;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { enqueueScan, ensureScanQueueTable } = require("@/app/lib/scan-queue-store") as {
      ensureScanQueueTable: (sql: unknown) => Promise<void>;
      enqueueScan: (opts: {
        eventId: string;
        repository: string;
        sha: string;
        host: "api";
        triggeredBy: string;
        metadata: Record<string, unknown>;
        sql: unknown;
      }) => Promise<{ duplicate: boolean; id: number | null; quota?: { allowed: boolean; status: string; reason?: string } }>;
    };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { quotaRefusalResponse } = require("@/app/lib/scan-queue-fairness") as {
      quotaRefusalResponse: (enq: unknown) => { status: number; retryAfter: string; body: Record<string, unknown> } | null;
    };
    const sql = getDb();
    await ensureScanQueueTable(sql);
    const queued = await enqueueScan({
      eventId: scanId,
      repository: `${parsed.owner}/${parsed.repo}`,
      // Placeholder digest, as POST /api/v1/scans: the row is repository-shaped,
      // an API request has no pushed commit. The requested ref is in metadata.
      sha: placeholderSha(`${parsed.repoUrl}@${parsed.ref ?? ""}`),
      host: "api",
      // GET /api/v1/scans/:id matches ownership on this suffix: tenant scoping.
      triggeredBy: `api_key:${key.id}`,
      metadata: {
        url: parsed.repoUrl,
        ref: parsed.ref,
        suite: FORENSIC_SUITE,
        modules: [...FORENSIC_MODULES],
        callbackUrl: null,
        apiKeyName: key.name,
        scanId,
      },
      sql,
    });
    const quotaRefused = quotaRefusalResponse(queued);
    if (quotaRefused) {
      await audit(String(key.id), parsed.repoUrl, quotaRefused.status);
      return NextResponse.json(quotaRefused.body, {
        status: quotaRefused.status,
        headers: { ...NO_STORE, "Retry-After": quotaRefused.retryAfter },
      });
    }
    if (queued.duplicate || queued.id === null) throw new Error("scan_queue did not record the row");
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "schema_not_checked") {
      await audit(String(key.id), parsed.repoUrl, 503);
      return NextResponse.json(
        { state: "not_checked", error: "Scan could not be queued: the database schema was not checked", code: "schema_not_checked" },
        { status: 503, headers: { ...NO_STORE, "Retry-After": "30" } },
      );
    }
    console.error(`[api/v1/gates/forensic-scan] enqueue failed for key ${key.id}: ${err instanceof Error ? err.message : String(err)}`);
    await audit(String(key.id), parsed.repoUrl, 503);
    return fail(503, "Scan could not be queued: try again shortly", "QUEUE_UNAVAILABLE", { "Retry-After": "30" });
  }

  await audit(String(key.id), parsed.repoUrl, 202);
  const pollUrl = `/api/v1/scans/${scanId}`;
  return NextResponse.json(
    { id: scanId, status: "queued", poll_url: pollUrl, modules: [...FORENSIC_MODULES] },
    { status: 202, headers: { ...NO_STORE, Location: pollUrl } },
  );
}
