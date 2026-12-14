/** GET /api/admin/learning/cron — scheduled CRON_SECRET-gated module-confidence refresh. */

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { getDb } from "@/app/lib/db";
const { tryOpenDb, runConfidenceRefresh } = require("@/app/lib/admin-db-http") as {
  tryOpenDb: <T>(fn: () => T) => T | null;
  runConfidenceRefresh: (sql: unknown, daysBack?: number) => Promise<{ updated: number; scanned: number }>;
};

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function authorizedCron(req: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET || "";
  const authHeader = req.headers.get("authorization") || "";
  if (cronSecret && authHeader.startsWith("Bearer ")) {
    const presented = Buffer.from(authHeader.slice(7));
    const expected = Buffer.from(cronSecret);
    if (presented.length === expected.length && timingSafeEqual(presented, expected)) return true;
  }
  return process.env.NODE_ENV !== "production";
}

export async function GET(req: NextRequest) {
  if (!authorizedCron(req)) return NextResponse.json({ ok: false, error: "unauthorised" }, { status: 401 });
  const sql = tryOpenDb(getDb);
  if (!sql) return NextResponse.json({ ok: false, error: "database not configured" }, { status: 503 });
  try {
    const result = await runConfidenceRefresh(sql, 30);
    return NextResponse.json({
      ok: true, cron: "module-confidence-refresh",
      updated: result.updated, scanned: result.scanned, ranAt: new Date().toISOString(),
    });
  } catch (err) {
    return NextResponse.json({ ok: false, error: `cron refresh failed: ${err instanceof Error ? err.message : "unknown"}` }, { status: 500 });
  }
}
