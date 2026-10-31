/**
 * GET /api/admin/metrics/fp-rate — rolling false-positive rate, admin-only.
 *
 * `?repository=owner/repo` scopes it to one repo (the question this route
 * was built to answer: what fraction of a hosted repo's recent findings
 * did its reviewers dismiss as noise); `?days=N` widens the window
 * (1–90, default 30). Omitting repository rolls up per repo across all
 * hosted scans. Three-state: the body says `measured` or `not_checked`
 * with the reason — a window with no data is never reported as 0%.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { getDb } from "@/app/lib/db";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { rollingFalsePositiveRate } = require("@/app/lib/fp-rate") as {
  rollingFalsePositiveRate: (
    sql: unknown,
    opts?: { repository?: string | null; days?: number },
  ) => Promise<Record<string, unknown>>;
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req);
  if (refused) return refused;
  const repository = req.nextUrl.searchParams.get("repository") || null;
  const days = Number(req.nextUrl.searchParams.get("days") || "") || undefined;
  let sql: ReturnType<typeof getDb>;
  try {
    sql = getDb();
  } catch {
    return NextResponse.json({ ok: false, error: "database not configured" }, { status: 503 });
  }
  try {
    const metrics = await rollingFalsePositiveRate(sql, { repository, days });
    return NextResponse.json({ ok: true, generated_at: new Date().toISOString(), ...metrics });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "metrics unavailable" },
      { status: 500 },
    );
  }
}
