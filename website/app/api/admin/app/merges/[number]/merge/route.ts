/**
 * POST /api/admin/app/merges/{number}/merge {head} -> {merged, sha?, reason?}.
 * Device token AND a request signature required (checked here, by requireDeviceAuth, before the handler runs); the server re-checks the head, CI and the approval itself.
 */

import { NextRequest } from "next/server";
import { runOpsRoute } from "@/app/lib/ops-app/http";
import * as appApi from "@/app/lib/ops-app/app-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ number: string }> };

export async function POST(req: NextRequest, route: Ctx) {
  const { number } = await route.params;
  return runOpsRoute(req, (ctx) => appApi.requireDeviceAuth(ctx, { signed: true }, (device) => appApi.mergeAction(ctx, device, number)));
}
