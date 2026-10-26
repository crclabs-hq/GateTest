/**
 * POST /api/admin/app/owner/{id}/done {} -> {committed, sha?}.
 * Device token AND a request signature required (checked here, by requireDeviceAuth, before the handler runs); commits to Gluecron main only after the queue validates.
 */

import { NextRequest } from "next/server";
import { runOpsRoute } from "@/app/lib/ops-app/http";
import * as appApi from "@/app/lib/ops-app/app-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(req: NextRequest, route: Ctx) {
  const { id } = await route.params;
  return runOpsRoute(req, (ctx) => appApi.requireDeviceAuth(ctx, { signed: true }, (device) => appApi.ownerDone(ctx, device, id)));
}
