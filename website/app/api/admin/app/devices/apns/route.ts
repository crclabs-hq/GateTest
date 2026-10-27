/**
 * POST /api/admin/app/devices/apns {token, environment} -> {ok}. Device token required (checked here, by requireDeviceAuth, before the handler runs).
 */

import { NextRequest } from "next/server";
import { runOpsRoute } from "@/app/lib/ops-app/http";
import * as appApi from "@/app/lib/ops-app/app-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  return runOpsRoute(req, (ctx) => appApi.requireDeviceAuth(ctx, {}, (device) => appApi.registerApns(ctx, device)));
}
