/**
 * POST /api/admin/app/pair {code, devicePublicKey, deviceName} -> {deviceToken, deviceId}. The only unauthenticated app route: the single-use pairing code is the credential.
 */

import { NextRequest } from "next/server";
import { runOpsRoute } from "@/app/lib/ops-app/http";
import * as appApi from "@/app/lib/ops-app/app-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// auth-public — the one deliberately unauthenticated app route: the phone has
// no device token until it pairs. The credential is the pairing code, which is
// single use, valid ten minutes, stored only as a sha256, and minted behind the
// admin gate. Failed attempts are counted and past PAIR_MAX_FAILURES the route
// answers 429, and the device public key is validated before the code is spent
// (lib/ops-app/pairing.js; tests/ops-app-auth.test.js pins each of these).
export async function POST(req: NextRequest) {
  return runOpsRoute(req, (ctx) => appApi.pair(ctx));
}
