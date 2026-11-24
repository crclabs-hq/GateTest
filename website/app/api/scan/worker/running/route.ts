/**
 * Internal read for the deploy drain: how many hosted scans are running right now.
 *
 * scripts/deploy/drain-wait.js polls this before `systemctl restart gatetest-web` so a deploy
 * does not throw away a 4-5 minute scan. CRON_SECRET bearer only (the same secret the tick
 * uses, fail-closed when unset); it reads one count and writes nothing. The service binds
 * 127.0.0.1, so the caller is the box itself.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { captureWorkerError } from "@/app/lib/worker-capture";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const scanWorker = require("@/app/lib/scan-worker");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const queueStore = require("@/app/lib/scan-queue-store");

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const authHeader = req.headers.get("authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!scanWorker.isAuthorisedTick({ cronHeader: bearer || null, isAdmin: false, env: process.env })) {
    return NextResponse.json({ error: "unauthorised" }, { status: 401 });
  }
  try {
    const running: number = await queueStore.countRunning(getDb());
    return NextResponse.json({ ok: true, running }, { status: 200 });
  } catch (err) {
    // not_checked, never a 0: the deploy must not read "nothing running" from a failed query.
    captureWorkerError(err, "scan-worker-running:count");
    console.error("[scan-worker/running] count failed:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ ok: false, state: "not_checked", code: "count_failed" }, { status: 503 });
  }
}
