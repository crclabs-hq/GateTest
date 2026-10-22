/**
 * POST /api/admin/app/devices/apns {token, environment} -> {ok}. Device token required.
 */

import { NextRequest } from "next/server";
import { runOpsRoute } from "@/app/lib/ops-app/http";
import * as appApi from "@/app/lib/ops-app/app-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  return runOpsRoute(req, (ctx) => appApi.registerApns(ctx));
}
