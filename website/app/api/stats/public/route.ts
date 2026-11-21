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
// The public average is over scans that may wear a score. A scan the time
// budget cut, or one that checked nothing, stored a number before GT-F.15 and
// would inflate it: the one SQL twin of the withhold rule (gate-verdict.js)
// keeps those rows out, and the count left out is said (GT-F.90).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { storedScoreReadableSql } = require("@/app/lib/gate-verdict") as { storedScoreReadableSql: (alias?: string) => string };

// Weekly installs, first scans and funnel steps per channel (GT-D.1). The
// reader answers `checked` with numbers or `not_checked` with a reason: it
// never turns an unreadable ledger into zeros.
const { weeklyAdoption } = require("@/app/lib/adoption-events") as {
  weeklyAdoption: (input?: { weeks?: number }) => Promise<
    | { state: "checked"; window_weeks: number; weeks: Array<{ week_start: string; channels: Record<string, Record<string, number>> }> }
    | { state: "not_checked"; reason: string }
  >;
};

// The repo's one per-IP limiter (lib/rate-limit.js through app/lib/db-rate-limit.js),
// the same preset the other public read API uses. This route is unauthenticated
// and each uncached GET runs four aggregates, so it is limited like the rest.
// The count lives in Postgres, so it holds across instances; a store failure
// fails OPEN to the per-instance count and is logged, never silent.
import { dbLimiter } from "@/app/lib/db-rate-limit";
const _statsLimiter = dbLimiter({ namespace: "stats-public", preset: "publicApi", failMode: "open" });

/** One sentence for what scans_completed / scans_total / repos_scanned count. */
const COUNTS_BASIS = "Scans run for an account (the scans table), never a saved free scan. App pull-request and push scans are not counted here.";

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
      sql`SELECT (AVG(score) FILTER (WHERE ${sql.unsafe(storedScoreReadableSql())}))::numeric(5,1) AS avg_score,
                 COUNT(*) FILTER (WHERE NOT ${sql.unsafe(storedScoreReadableSql())})::int AS ungraded
          FROM scans WHERE status = 'completed' AND tier <> ${FREE_TIER}`,
    ]) as unknown as [
      Array<{ total: number; completed: number }>,
      Array<{ repos: number }>,
      Array<{ avg_score: string | null; ungraded: number | null }>,
    ];

    const total = countRow[0]?.total ?? 0;
    const completed = countRow[0]?.completed ?? 0;
    const repos = reposRow[0]?.repos ?? 0;
    const avgScore = scoreRow[0]?.avg_score ? Number(scoreRow[0].avg_score) : null;
    // Completed scans left out of avg_score because they carry no readable score.
    const ungraded = scoreRow[0]?.ungraded ?? 0;

    return NextResponse.json(
      {
        scans_completed: completed,
        scans_total: total,
        repos_scanned: repos,
        avg_score: avgScore,
        scans_ungraded: ungraded,
        // What these numbers count (walk 2026-11-22: 0 here while /status showed
        // 885 queued scans in a day): rows of the `scans` table only, i.e. scans
        // run for an account, never a saved free scan. Pull-request and push scans
        // through the App live in scan_queue, which holds no repository
        // visibility, so they are in neither number rather than published
        // without proof that the repository is public.
        counts_basis: COUNTS_BASIS,
        stats_state: "checked",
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
    // DB unavailable — NOT zeros: an unreadable table is "not checked", never
    // "no scans" (Doctrine 1). Consumers read `stats_state`.
    return NextResponse.json(
      {
        scans_completed: null,
        scans_total: null,
        repos_scanned: null,
        avg_score: null,
        scans_ungraded: null,
        counts_basis: COUNTS_BASIS,
        stats_state: "not_checked",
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
