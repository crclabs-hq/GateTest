/**
 * POST /api/admin/app/alerts/tick. Bearer CRON_SECRET, checked here by requireCronSecret (a machine caller, no device): computes the alerts and pushes each at most once per condition.
 */

import { NextRequest } from "next/server";
import { runOpsRoute } from "@/app/lib/ops-app/http";
import * as appApi from "@/app/lib/ops-app/app-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  return runOpsRoute(req, (ctx) => appApi.requireCronSecret(ctx, () => appApi.alertsTick(ctx)));
}
