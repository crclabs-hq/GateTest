/** POST/GET /api/admin/learning/refresh — recompute or inspect per-module FP confidence scores. */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { getDb } from "@/app/lib/db";
const { tryOpenDb, runConfidenceRefresh } = require("@/app/lib/admin-db-http") as {
  tryOpenDb: <T>(fn: () => T) => T | null;
  runConfidenceRefresh: (sql: unknown, daysBack?: number) => Promise<{ updated: number; scanned: number }>;
};
const moduleConfidence = require("@/app/lib/module-confidence.js") as {
  ensureModuleConfidenceTable: (sql: unknown) => Promise<void>;
};

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true });
  if (refused) return refused;
  const sql = tryOpenDb(getDb);
  if (!sql) return NextResponse.json({ ok: false, error: "database not configured" }, { status: 503 });
  try {
    const result = await runConfidenceRefresh(sql, 30);
    return NextResponse.json({
      ok: true, updated: result.updated, scanned: result.scanned,
      message: `Refreshed ${result.updated} module-confidence rows from ${result.scanned} dissent aggregate(s).`,
    });
  } catch (err) {
    return NextResponse.json({ ok: false, error: `refresh failed: ${err instanceof Error ? err.message : "unknown"}` }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req);
  if (refused) return refused;
  const sql = tryOpenDb(getDb);
  if (!sql) return NextResponse.json({ ok: false, error: "database not configured" }, { status: 503 });
  try {
    await moduleConfidence.ensureModuleConfidenceTable(sql);
    interface LastRow { updated_at: string; module: string; pattern_hash: string | null; score: string | number; }
    interface StatsRow { tracked: string | number; min_score: string | number; max_score: string | number; lowest_score_module: string; }
    const sqlT = sql as unknown as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown[]>;
    const last = (await sqlT`SELECT updated_at, module, pattern_hash, score FROM module_confidence ORDER BY updated_at DESC LIMIT 1`) as LastRow[];
    const stats = (await sqlT`
      SELECT COUNT(*) AS tracked, MIN(score) AS min_score, MAX(score) AS max_score,
        (SELECT module FROM module_confidence ORDER BY score ASC LIMIT 1) AS lowest_score_module
      FROM module_confidence
    `) as StatsRow[];
    return NextResponse.json({
      ok: true,
      lastUpdated: last[0]?.updated_at || null,
      tracked: Number(stats[0]?.tracked) || 0,
      minScore: stats[0]?.min_score == null ? null : Number(stats[0].min_score),
      maxScore: stats[0]?.max_score == null ? null : Number(stats[0].max_score),
      lowestScoreModule: stats[0]?.lowest_score_module || null,
    });
  } catch (err) {
    return NextResponse.json({ ok: false, error: `stats unavailable: ${err instanceof Error ? err.message : "unknown"}` }, { status: 500 });
  }
}
