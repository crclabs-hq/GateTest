/**
 * POST /api/admin/app/pair {code, devicePublicKey, deviceName} -> {deviceToken, deviceId}. The only unauthenticated app route: the single-use pairing code is the credential.
 */

import { NextRequest } from "next/server";
import { runOpsRoute } from "@/app/lib/ops-app/http";
import * as appApi from "@/app/lib/ops-app/app-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  return runOpsRoute(req, (ctx) => appApi.pair(ctx));
}
