/** POST /api/digests/tick: coalesced high-signal digest (GT-C.27); CRON_SECRET bearer, one digest per destination per UTC day. */
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "../../../lib/db";
import { publicError } from "@/app/lib/api-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const { isAuthorisedTick } = require("@/app/lib/scan-worker") as { isAuthorisedTick: (a: { cronHeader: string | null; isAdmin: boolean; env: NodeJS.ProcessEnv }) => boolean };
const { runDigestTick } = require("../../../../../src/core/digest-driver.js") as { runDigestTick: (sql: unknown) => Promise<Record<string, unknown>> };

export async function POST(req: NextRequest): Promise<NextResponse> {
  const bearer = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
  if (!bearer || !isAuthorisedTick({ cronHeader: bearer, isAdmin: false, env: process.env })) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try { return NextResponse.json(await runDigestTick(getDb())); } catch (err) { return NextResponse.json(publicError(err, "server_error", "digest tick"), { status: 500 }); }
}
