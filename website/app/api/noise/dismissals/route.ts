/**
 * GET /api/noise/dismissals
 *
 * The authenticated key owner's own website dismissals as rule ids and counts
 * (GT-F.44 part 2). The contract lives in app/lib/noise-dismissals.js.
 *
 *   200 { status: "ok", scope: "key-owner", rules: [{ rule, count }] }
 *   401 { status: "unauthorized" }          no or invalid key
 *   503 { status: "not_checked", reason }   store unreadable
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { authenticateTelemetryKey } from "@/app/lib/api-key";
import { dbLimiter } from "@/app/lib/db-rate-limit";
import { ensureDismissalsSchema } from "@/app/lib/finding-feedback-store";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handleDismissals } = require("@/app/lib/noise-dismissals");

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const _limiter = dbLimiter({ namespace: "noise-dismissals", preset: "telemetry", failMode: "open" });

export async function GET(req: NextRequest) {
  // finding_dismissals is created on the first dismissal; a reader that arrives first needs it too.
  // The contract promises 503 not_checked when the store cannot be read: a schema that is behind
  // (ok:false) or a database that is down (throw) both answer it, with fixed text.
  const notChecked = () => NextResponse.json(
    { status: "not_checked", reason: "dismissals store not checked" },
    { status: 503 },
  );
  try {
    const schema = await ensureDismissalsSchema();
    if (!schema.ok) return notChecked();
  } catch (err) {
    console.error("[api/noise/dismissals] DISMISSALS_SCHEMA_UNAVAILABLE:", err instanceof Error ? err.message : String(err));
    return notChecked();
  }
  const r = await handleDismissals({
    req,
    authenticate: authenticateTelemetryKey,
    getSql: getDb,
    limiter: _limiter,
  });
  return NextResponse.json(r.body, { status: r.status, headers: r.headers as Record<string, string> });
}
