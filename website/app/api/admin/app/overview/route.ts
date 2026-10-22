/**
 * GET /api/admin/app/overview. Device token required.
 */

import { NextRequest } from "next/server";
import { runOpsRoute } from "@/app/lib/ops-app/http";
import * as appApi from "@/app/lib/ops-app/app-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  return runOpsRoute(req, (ctx) => appApi.overview(ctx));
}
