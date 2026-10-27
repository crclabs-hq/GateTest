/**
 * GET /api/stats/public
 *
 * Returns live aggregate stats for the social proof layer on the homepage.
 * Queries the Neon scans table. Result is cached at the edge for 1 hour so
 * the homepage doesn't hammer the DB on every render.
 *
 * Falls back gracefully when DATABASE_URL is not set (e.g. preview deploys).
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
// A saved free scan (lib/scan-claim.js) is never an account scan: it moves no
// badge and no public count. One definition of its tier, passed as a value.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { FREE_TIER } = require("@/app/lib/scan-claim") as { FREE_TIER: string };

// Weekly installs, first scans and funnel steps per channel (GT-D.1). The
// reader answers `checked` with numbers or `not_checked` with a reason: it
// never turns an unreadable ledger into zeros.
const { weeklyAdoption } = require("@/app/lib/adoption-events") as {
  weeklyAdoption: (input?: { weeks?: number }) => Promise<
    | { state: "checked"; window_weeks: number; weeks: Array<{ week_start: string; channels: Record<string, Record<string, number>> }> }
    | { state: "not_checked"; reason: string }
  >;
};

// The repo's one per-IP limiter (lib/rate-limit.js), the same preset the other
// public read API uses. This route is unauthenticated and each uncached GET
// runs four aggregates, so it is limited like the rest. The count lives in
// Postgres (createFixedWindowCounter), so it holds across instances; a store
// failure fails OPEN to the per-instance count and is logged, never silent.
const { createLimiter, createFixedWindowCounter, PRESETS } = require("@lib/rate-limit") as {
  createLimiter: (opts: {
    windowMs: number;
    maxRequests: number;
    dbBackedFn?: (key: string, windowMs: number) => Promise<{ count: number; ttl: number }>;
    onDbError?: (err: unknown) => void;
  }) => {
    guard: (req: NextRequest) => Promise<{ allowed: boolean; status?: number; body?: Record<string, unknown>; headers?: Record<string, string> }>;
  };
  createFixedWindowCounter: (opts: {
    getSql: () => unknown;
    namespace: string;
  }) => (key: string, windowMs: number) => Promise<{ count: number; ttl: number }>;
  PRESETS: Record<string, { windowMs: number; maxRequests: number }>;
};
const _statsLimiter = createLimiter({
  ...PRESETS.publicApi,
  dbBackedFn: createFixedWindowCounter({
    namespace: "stats-public",
    getSql: () => {
      if (!process.env.DATABASE_URL) throw new Error("persistence unavailable");
      return getDb();
    },
  }),
  onDbError: (err) => {
    console.warn(`[stats/public] rate-limit store unavailable, limiting per instance only: ${err instanceof Error ? err.message : String(err)}`);
  },
});

export const dynamic = "force-dynamic";
export const revalidate = 3600; // 1-hour ISR cache

export async function GET(req: NextRequest) {
  const _rl = await _statsLimiter.guard(req);
  if (!_rl.allowed) {
    return NextResponse.json(_rl.body ?? { error: "Too many requests" }, {
      status: _rl.status ?? 429,
      headers: _rl.headers,
    });
  }
  const adoption = await weeklyAdoption();
  // `adoption` is the object when read, null when not; `adoption_state` says which
  // (and why), so a consumer never has to read a missing number as zero.
  const adoptionFields = adoption.state === "checked"
    ? { adoption, adoption_state: "checked" }
    : { adoption: null, adoption_state: "not_checked", adoption_reason: adoption.reason };
  try {
    const sql = getDb();

    const [countRow, reposRow, scoreRow] = await Promise.all([
      sql`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'completed')::int AS completed FROM scans WHERE tier <> ${FREE_TIER}`,
      sql`SELECT COUNT(DISTINCT repo_url)::int AS repos FROM scans WHERE status = 'completed' AND tier <> ${FREE_TIER}`,
      sql`SELECT AVG(score)::numeric(5,1) AS avg_score FROM scans WHERE status = 'completed' AND score IS NOT NULL AND tier <> ${FREE_TIER}`,
    ]) as unknown as [
      Array<{ total: number; completed: number }>,
      Array<{ repos: number }>,
      Array<{ avg_score: string | null }>,
    ];

    const total = countRow[0]?.total ?? 0;
    const completed = countRow[0]?.completed ?? 0;
    const repos = reposRow[0]?.repos ?? 0;
    const avgScore = scoreRow[0]?.avg_score ? Number(scoreRow[0].avg_score) : null;

    return NextResponse.json(
      {
        scans_completed: completed,
        scans_total: total,
        repos_scanned: repos,
        avg_score: avgScore,
        ...adoptionFields,
        generated_at: new Date().toISOString(),
      },
      {
        headers: {
          "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=7200",
        },
      }
    );
  } catch {
    // DB unavailable — return zeros so the UI degrades gracefully
    return NextResponse.json(
      {
        scans_completed: 0,
        scans_total: 0,
        repos_scanned: 0,
        avg_score: null,
        ...adoptionFields,
        generated_at: new Date().toISOString(),
        note: "stats unavailable",
      },
      {
        headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=120" },
      }
    );
  }
}
