/** GET /api/admin/learning/trend — time-bucketed dissent and FP-rate trend feed. */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { getDb } from "@/app/lib/db";
const { tryOpenDb } = require("@/app/lib/admin-db-http") as { tryOpenDb: <T>(fn: () => T) => T | null };

const dissentStore = require("@/app/lib/dissent-store.js") as { ensureDissentTable: (sql: unknown) => Promise<void> };
const fpTrend = require("@/app/lib/fp-trend.js") as {
  DEFAULT_DAYS_BACK: number; DEFAULT_BUCKET_DAYS: number;
  bucketDissentRows: (rows: unknown[], opts: { bucketDays: number; daysBack: number }) => Array<Record<string, unknown>>;
  computeFpRateTrend: (buckets: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
  summariseTrend: (buckets: Array<Record<string, unknown>>) => Record<string, unknown>;
};

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req);
  if (refused) return refused;
  const sql = tryOpenDb(getDb);
  if (!sql) return NextResponse.json({ ok: false, error: "database not configured" }, { status: 503 });

  const url = new URL(req.url);
  const daysBack = Number(url.searchParams.get("daysBack")) || fpTrend.DEFAULT_DAYS_BACK;
  const bucketDays = Number(url.searchParams.get("bucketDays")) || fpTrend.DEFAULT_BUCKET_DAYS;
  try {
    await dissentStore.ensureDissentTable(sql);
    const sqlT = sql as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown[]>;
    const rows = await sqlT`
      SELECT created_at, module, kind, repo_url_hash FROM dissent
      WHERE created_at > NOW() - (${daysBack} || ' days')::interval ORDER BY created_at ASC
    `;
    const buckets = fpTrend.computeFpRateTrend(fpTrend.bucketDissentRows(rows, { bucketDays, daysBack }));
    return NextResponse.json({
      ok: true, meta: { daysBack, bucketDays, totalDissentRows: rows.length },
      buckets, summary: fpTrend.summariseTrend(buckets),
    });
  } catch (err) {
    return NextResponse.json({ ok: false, error: `trend unavailable: ${err instanceof Error ? err.message : "unknown"}` }, { status: 500 });
  }
}
