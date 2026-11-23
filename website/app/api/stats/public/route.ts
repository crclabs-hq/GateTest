/**
 * GET /api/stats/public
 *
 * Returns live aggregate stats for the social proof layer on the homepage.
 * PUBLIC repositories only (Craig 2026-11-21: nothing about a private repository is served publicly): the
 * counts come from scan_history, over repositories whose newest scan was recorded public from the host's own
 * signed data. The paid-scans table records no visibility, so nothing is read from it here: the average score
 * and the ungraded count, which only that table can give, are reported as not checked, never as a number that
 * mixes private repositories in. Cached for a few minutes so a repository that turns private stops counting.
 *
 * Falls back gracefully when DATABASE_URL is not set (e.g. preview deploys).
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getPublicScanStats } = require("@/app/lib/scan-history-store") as {
  getPublicScanStats: (sql: unknown) => Promise<{ scans: number; repos: number; ready: boolean }>;
};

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

    const stats = await getPublicScanStats(sql);
    // Before the visibility migration has run every row is private: nothing is public to count yet.
    const completed = stats.scans;
    const total = stats.scans;
    const repos = stats.repos;
    const avgScore: number | null = null;
    const ungraded: number | null = null;

    return NextResponse.json(
      {
        scans_completed: completed,
        scans_total: total,
        repos_scanned: repos,
        avg_score: avgScore,
        scans_ungraded: ungraded,
<<<<<<< Updated upstream
        avg_score_state: "not_checked",
        avg_score_reason: "scores of public repositories are not aggregated: the paid-scans table records no visibility",
=======
        // What these numbers count (walk 2026-11-22: 0 here while /status showed
        // 885 queued scans in a day): rows of the `scans` table only, i.e. scans
        // run for an account, never a saved free scan. Pull-request and push scans
        // through the App live in scan_queue, which holds no repository
        // visibility, so they are in neither number rather than published
        // without proof that the repository is public.
        counts_basis: COUNTS_BASIS,
        stats_state: "checked",
>>>>>>> Stashed changes
        ...adoptionFields,
        generated_at: new Date().toISOString(),
      },
      {
        headers: {
          "Cache-Control": "public, max-age=60, s-maxage=300",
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
