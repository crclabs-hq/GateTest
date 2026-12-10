/**
 * POST /api/telemetry/scan
 *
 * Central ingest for anonymized per-scan finding signal. CLI/MCP machines
 * flush their local buffer here (see src/core/telemetry-uploader.js); the
 * body is { records: [...] } where each record is module names + integer
 * counts + gate status, plus per-rule ids with fired / silenced integers
 * (the /noise leaderboard). NEVER code, paths, finding text, or repo identity.
 *
 * Defense in depth: the recorder already strips PII, and sanitizeRecord here
 * REJECTS any record carrying a path/content/message-shaped key. The store
 * degrades softly when DATABASE_URL is unset (returns 503 so the client keeps
 * buffering) — which is exactly today's state while gatetest.io is stale.
 *
 *   200 { ok: true, accepted, rejected, rulesRefused } — persisted (client drops the batch)
 *   400 { ok: false, error }               — malformed / all records rejected
 *   429                                     — rate limited
 *   503 { ok: false, error }               — persistence unavailable (keep buffering)
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "../../../lib/json-body";
import { recordScanBatch } from "@/app/lib/scan-telemetry-store";
import { authenticateTelemetryKey } from "@/app/lib/api-key";
import { sanitizeRecord } from "@/app/lib/scan-telemetry-sanitize";
import { CLASS_LIST_NOT_CHECKED } from "../../../../../src/core/rule-identity";
import { recordLocalSurfaceUsage } from "@/app/lib/usage-ledger";
import { recordLocalInstall } from "@/app/lib/adoption-events";
import { dbLimiter } from "@/app/lib/db-rate-limit";

const _telemetryLimiter = dbLimiter({ namespace: "telemetry-scan", preset: "telemetry", failMode: "open" });

export const runtime = "nodejs";

// Telemetry batches carry up to 200–500 anonymized scan records (~2.3 MiB for 200 full scans).
const MAX_BODY_BYTES = 4 * 1024 * 1024;

// auth-public — anonymous flywheel ingest from CLI/MCP machines, which hold no
// credential by design. Body is module names + integer counts only (sanitizeRecord
// REJECTS path/content/message-shaped keys); rate limited above. A machine that
// ALSO sends a valid API key (GATETEST_API_KEY: a gt_live_ REST key or a gtmcp_
// MCP subscription key) gets its scans counted in the
// usage view — the key only chooses whose usage row it is; it never gates,
// narrows or rejects the telemetry, which is accepted exactly as for anonymous.
export async function POST(req: NextRequest) {
  const _rl = await _telemetryLimiter.guard(req);
  if (!_rl.allowed) {
    return NextResponse.json(_rl.body ?? { ok: false, error: "rate limited" }, {
      status: _rl.status ?? 429,
      headers: _rl.headers as Record<string, string>,
    });
  }

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { ok: false, error: read.status === 413 ? "Request body too large" : "invalid JSON body" },
      { status: read.status },
    );
  }
  const body = read.body as { records?: unknown[]; installId?: unknown };

  const records = Array.isArray(body?.records) ? body.records : null;
  if (!records || records.length === 0) {
    return NextResponse.json({ ok: false, error: "records[] required" }, { status: 400 });
  }

  // Attribution only from an authenticated key's account; anonymous uploads stay unattributed.
  const presented = req.headers.get("authorization") || req.headers.get("x-api-key");
  const auth = presented ? await _authenticate(req) : null;
  const email = auth?.ok ? (auth.key as { customer_email?: unknown }).customer_email : null;
  const result = await recordScanBatch(records, { org: typeof email === "string" ? email : null });

  if (result.ok) {
    // Written only after the telemetry itself persisted: a 503 makes the client
    // keep and re-send the batch, and a row written before that would double.
    const usage = await _recordLocalUsage(auth, records);
    // The anonymous install id (src/core/install-id.js) books the install and
    // its first scan once. Absent from an opted-out or older client, in which
    // case nothing is counted and the response shape is unchanged.
    const install = await _recordInstall(body.installId, records);
    return NextResponse.json({
      ok: true,
      accepted: result.accepted,
      rejected: result.rejected,
      rulesRefused: result.rulesRefused,
      ...(usage ? { usage } : {}),
      ...(install ? { install } : {}),
    });
  }

  // Persistence not wired yet (pre-Vapron) → 503 so the client keeps buffering.
  if (result.reason === "persistence-unavailable" || result.reason === "persistence-failed") {
    return NextResponse.json({ ok: false, error: "persistence unavailable" }, { status: 503 });
  }
  if (result.reason === CLASS_LIST_NOT_CHECKED) {
    return NextResponse.json({ ok: false, error: CLASS_LIST_NOT_CHECKED }, { status: 503 });
  }

  // Everything else (empty / all-rejected / batch-too-large / forbidden shape)
  // is the client's fault — 400 so it doesn't retry the same bad payload.
  return NextResponse.json({ ok: false, error: result.reason || "rejected" }, { status: 400 });
}

type TelemetryAuth = Awaited<ReturnType<typeof authenticateTelemetryKey>>;

/** One key lookup per upload (it names both the usage row and the org); a throw is an unverifiable key. */
async function _authenticate(req: NextRequest): Promise<TelemetryAuth> {
  try {
    return await authenticateTelemetryKey(req);
  } catch (err) { // error-ok — an unverifiable key is simply not used
    console.warn("[telemetry/scan] key check skipped:", (err as Error)?.message);
    return { ok: false } as TelemetryAuth;
  }
}

/**
 * Best-effort usage rows for an upload that carries a valid API key. Returns
 * null when no key was presented (anonymous, the common case); otherwise the
 * three-state outcome. Never throws: an invalid, revoked or unverifiable key
 * is simply not used, and a failing ledger costs one warning (inside
 * recordLocalSurfaceUsage), never the response.
 */
async function _recordLocalUsage(
  auth: TelemetryAuth | null,
  records: unknown[],
): Promise<{ state: string; written: number; duplicates?: number } | null> {
  if (!auth) return null;
  try {
    if (!auth.ok) return { state: "not_checked", written: 0 };
    const clean: object[] = [];
    for (const raw of records) {
      const r = sanitizeRecord(raw);
      if (r.ok && r.record) clean.push(r.record);
    }
    const out = await recordLocalSurfaceUsage({ key: auth.key, records: clean });
    return {
      state: out.state,
      written: out.written,
      // Present only on a re-sent batch, so the common response shape is unchanged.
      ...(out.duplicates ? { duplicates: out.duplicates } : {}),
    };
  } catch (err) { // error-ok — usage is observability; the telemetry is already accepted
    console.warn("[telemetry/scan] usage write skipped:", (err as Error)?.message);
    return { state: "failed", written: 0 };
  }
}

/**
 * Adoption count for an upload that carries an install id. Null when none was
 * sent (the common case for an older or opted-out client). Never throws; the
 * telemetry is already accepted.
 */
async function _recordInstall(
  installId: unknown,
  records: unknown[],
): Promise<{ state: string } | null> {
  if (typeof installId !== "string") return null;
  try {
    const clean: object[] = [];
    for (const raw of records) {
      const r = sanitizeRecord(raw);
      if (r.ok && r.record) clean.push(r.record);
    }
    const out = await recordLocalInstall({ installId, records: clean as Array<{ surface?: string }> });
    return { state: out.state };
  } catch (err) { // error-ok — adoption counting is observability; the telemetry is already accepted
    console.warn("[telemetry/scan] install count skipped:", (err as Error)?.message);
    return { state: "not_recorded" };
  }
}
