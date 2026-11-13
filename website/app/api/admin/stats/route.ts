/**
 * Admin Stats API — Returns scan and customer data from the database.
 *
 * GET /api/admin/stats
 *
 * Admin-only: requires valid admin session cookie.
 * Returns recent scans, customer list, and aggregate stats.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { getDb } from "../../../lib/db";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const marketplacePurchaseStore = require("../../../lib/marketplace-purchase-store");
// One definition of "this stored scan may wear its score" (gate-verdict.js,
// GT-F.90): the list shows no number for a cut scan and the average leaves it out.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { storedScoreReadableSql } = require("../../../lib/gate-verdict") as { storedScoreReadableSql: (alias?: string) => string };

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req);
  if (refused) return refused;

  try {
    let sql: ReturnType<typeof getDb>;
    try {
      sql = getDb();
    } catch {
      // DATABASE_URL unset — same empty-state shape as "tables not
      // initialized yet" below, so the dashboard renders instead of 500ing
      // on a config gap that isn't actually a query failure.
      return NextResponse.json({
        scans: [],
        customers: [],
        stats: {
          total_scans: 0,
          completed_scans: 0,
          failed_scans: 0,
          total_revenue: 0,
          avg_score: 0,
          avg_duration_ms: 0,
          total_customers: 0,
          marketplace_active_installs: 0,
        },
        note: "DATABASE_URL not set.",
      });
    }

    // Recent scans (last 50)
    const recentScans = await sql`
      SELECT id, session_id, customer_email, repo_url, tier, status,
             CASE WHEN ${sql.unsafe(storedScoreReadableSql())} THEN score END AS score,
             (status = 'completed' AND NOT ${sql.unsafe(storedScoreReadableSql())}) AS grade_withheld,
             duration_ms, tier_price_usd, created_at, completed_at
      FROM scans ORDER BY created_at DESC LIMIT 50`;

    // All customers
    const customers = await sql`
      SELECT id, email, github_login, stripe_customer_id, total_scans,
             total_spent_usd, created_at
      FROM customers ORDER BY created_at DESC LIMIT 100`;

    // Aggregate stats
    const statsResult = await sql`
      SELECT
        COUNT(*)::int AS total_scans,
        COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_scans,
        COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_scans,
        COALESCE(SUM(tier_price_usd), 0)::numeric AS total_revenue,
        COALESCE(AVG(score) FILTER (WHERE ${sql.unsafe(storedScoreReadableSql())}), 0)::int AS avg_score,
        COUNT(*) FILTER (WHERE status = 'completed' AND NOT ${sql.unsafe(storedScoreReadableSql())})::int AS ungraded_scans,
        COALESCE(AVG(duration_ms), 0)::int AS avg_duration_ms
      FROM scans`;

    const stats = statsResult[0] || {
      total_scans: 0,
      completed_scans: 0,
      failed_scans: 0,
      total_revenue: 0,
      avg_score: 0,
      ungraded_scans: 0,
      avg_duration_ms: 0,
    };

    const customerCount = await sql`
      SELECT COUNT(*)::int AS total FROM customers`;

    // GitHub Marketplace active-install count (from marketplace_purchase
    // webhook deliveries) — best-effort, never fails the whole stats page.
    let marketplaceActiveInstalls = 0;
    try {
      marketplaceActiveInstalls = (await marketplacePurchaseStore.summarize(sql)).activeInstalls;
    } catch { // error-ok — an ops dashboard number is not a critical path
      marketplaceActiveInstalls = 0;
    }

    return NextResponse.json({
      scans: recentScans,
      customers,
      stats: {
        ...stats,
        total_customers: customerCount[0]?.total || 0,
        marketplace_active_installs: marketplaceActiveInstalls,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    // If tables don't exist yet, return empty state rather than crashing
    if (message.includes("does not exist") || message.includes("relation")) {
      return NextResponse.json({
        scans: [],
        customers: [],
        stats: {
          total_scans: 0,
          completed_scans: 0,
          failed_scans: 0,
          total_revenue: 0,
          avg_score: 0,
          avg_duration_ms: 0,
          total_customers: 0,
          marketplace_active_installs: 0,
        },
        note: "Database tables not initialized. Run POST /api/db/init first.",
      });
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
