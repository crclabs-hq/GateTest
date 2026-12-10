/**
 * POST /api/digests/tick — deliver the coalesced high-signal digest (GT-C.27).
 * Driven by a daily timer (unit pending G1 sign-off) hitting this route with the CRON_SECRET bearer. Sends at most one digest
 * per destination per UTC day (digest_deliveries); a second fire sends nothing.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "../../../lib/db";
import { publicError } from "@/app/lib/api-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const scanWorker = require("@/app/lib/scan-worker") as { isAuthorisedTick: (a: { cronHeader: string | null; isAdmin: boolean; env: NodeJS.ProcessEnv }) => boolean };
const { runDigestTick } = require("@/app/lib/digest-driver") as { runDigestTick: (sql: unknown) => Promise<Record<string, unknown>> };

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = req.headers.get("authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!bearer || !scanWorker.isAuthorisedTick({ cronHeader: bearer, isAdmin: false, env: process.env })) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    return NextResponse.json(await runDigestTick(getDb()));
  } catch (err) {
    return NextResponse.json(publicError(err, "server_error", "digest tick"), { status: 500 });
  }
}
