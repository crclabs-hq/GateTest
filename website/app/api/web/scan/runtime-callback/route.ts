/**
 * Platform (Tallrig) → GateTest runtime callback.
 *
 * The platform worker POSTs here after a headless-browser runtime scan finishes
 * (success OR failure). We verify the HMAC signature (fail-closed,
 * Forbidden #15), parse the runtime payload, and persist it on the
 * scan_queue row keyed by the scan id. The next scan/status poll will
 * surface the merged static + runtime results to the customer.
 *
 * Inbound contract (platform side):
 *   POST /api/web/scan/runtime-callback
 *   headers:
 *     X-GateTest-Signature: hex(hmac-sha256(secret, body))
 *     X-GateTest-Timestamp: unix-seconds
 *   body (JSON):
 *     {
 *       "scanId": "scn_xxx",
 *       "status": "completed" | "failed",
 *       "durationMs": 4321,
 *       "findings": [                     // empty array when status:failed
 *         { "name": "runtime-errors:page-error", "severity": "error",
 *           "passed": false, "message": "..." },
 *         ...
 *       ],
 *       "error": "..."                    // only when status:failed
 *     }
 *
 * Fail-closed semantics:
 *   - Missing TALLRIG_DISPATCH_SECRET (or its VAPRON_/CRONTECH_ alias) → 503 (we won't process callbacks
 *     when we can't verify them).
 *   - Missing/invalid signature → 401.
 *   - Replay protection: reject timestamps older than 5 minutes.
 *
 * Response: 200 { received: true } on success, 4xx with { error } otherwise.
 */

import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 15;

const REPLAY_WINDOW_SEC = 300; // 5 minutes

interface RuntimeFinding {
  name?: string;
  severity?: string;
  passed?: boolean;
  message?: string;
}

interface RuntimeCallbackBody {
  scanId?: string;
  status?: "completed" | "failed";
  durationMs?: number;
  findings?: RuntimeFinding[];
  error?: string;
}

export async function POST(req: NextRequest) {
  // 1. Read RAW body — JSON.parse after, because the HMAC must be over
  //    the exact bytes the platform signed.
  const raw = await req.text();

  // 2. Resolve the dispatch secret. Fail-closed when absent.
  //    Read through platform-config so the precedence is the ONE definition
  //    the outbound dispatch uses: TALLRIG_DISPATCH_SECRET → VAPRON_ → CRONTECH_.
  //    Before 2026-09-15 this route read VAPRON_/CRONTECH_ directly, so a box
  //    flipped to TALLRIG_* alone would have dispatched jobs it could never
  //    verify the results of (every callback 503).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { platformEnv } = require("@/app/lib/platform-config") as {
    platformEnv: (name: string) => string | undefined;
  };
  const secret = platformEnv("DISPATCH_SECRET");
  if (!secret) {
    return NextResponse.json(
      { error: "Callback verification not configured" },
      { status: 503 }
    );
  }

  // 3. Verify signature.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { verifySignature, SIGNATURE_HEADER, TIMESTAMP_HEADER } = require("@/app/lib/vapron-dispatch") as {
    verifySignature: (body: string, sig: string | null | undefined, secret: string) => boolean;
    SIGNATURE_HEADER: string;
    TIMESTAMP_HEADER: string;
  };

  const sig = req.headers.get(SIGNATURE_HEADER) || req.headers.get(SIGNATURE_HEADER.toLowerCase());
  if (!sig || !verifySignature(raw, sig, secret)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  // 4. Replay protection.
  const tsHeader = req.headers.get(TIMESTAMP_HEADER) || req.headers.get(TIMESTAMP_HEADER.toLowerCase());
  const ts = Number(tsHeader);
  if (!Number.isFinite(ts) || ts <= 0) {
    return NextResponse.json({ error: "Missing or invalid timestamp" }, { status: 401 });
  }
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > REPLAY_WINDOW_SEC) {
    return NextResponse.json({ error: "Timestamp outside replay window" }, { status: 401 });
  }

  // 5. Parse + validate body.
  let body: RuntimeCallbackBody;
  try {
    body = JSON.parse(raw) as RuntimeCallbackBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body.scanId || typeof body.scanId !== "string") {
    return NextResponse.json({ error: "scanId is required" }, { status: 400 });
  }
  if (body.status !== "completed" && body.status !== "failed") {
    return NextResponse.json({ error: "status must be 'completed' or 'failed'" }, { status: 400 });
  }
  if (body.status === "completed" && !Array.isArray(body.findings)) {
    return NextResponse.json({ error: "findings[] required when status is completed" }, { status: 400 });
  }

  // 6. Persist runtime payload onto the scan_queue row.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getDb } = require("@/app/lib/db") as { getDb: () => (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown> };
  let sql;
  try {
    sql = getDb();
  } catch {
    // DB not configured locally — still ack so the platform does not retry.
    // Log so the operator can see the dropped payload.
    console.warn(`[runtime-callback] DB unavailable; dropped runtime payload for scan ${body.scanId}`);
    return NextResponse.json({ received: true, persisted: false }, { status: 200 });
  }

  try {
    // The runtime_* columns are owned by the baseline (ADR-003); a database
    // behind it answers not_checked with no statement run.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    await require("@/app/lib/migrate/require-schema").assertSchema(1);
    const payload = {
      status: body.status,
      durationMs: body.durationMs ?? null,
      findings: body.status === "completed" ? body.findings : [],
      error: body.status === "failed" ? body.error || "unknown" : null,
    };
    const rows = (await sql`
      UPDATE scan_queue
      SET runtime_status = ${body.status},
          runtime_payload = ${JSON.stringify(payload)}::jsonb,
          runtime_completed_at = NOW()
      WHERE event_id = ${body.scanId}
      RETURNING id
    `) as Array<{ id: number }>;

    if (rows.length === 0) {
      return NextResponse.json(
        { received: true, persisted: false, reason: "scanId not found in queue" },
        { status: 200 }
      );
    }

    return NextResponse.json({ received: true, persisted: true, scanId: body.scanId }, { status: 200 });
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "schema_not_checked") {
      // 503, not 200: the payload was not stored, so the sender must retry.
      return NextResponse.json({ state: "not_checked", received: true, persisted: false, code: "schema_not_checked" }, { status: 503 });
    }
    console.warn(
      `[runtime-callback] Failed to persist runtime payload for scan ${body.scanId}: ${err instanceof Error ? err.message : String(err)}`
    );
    // Still 200 so the platform does not retry — we logged the dropped data.
    return NextResponse.json({ received: true, persisted: false }, { status: 200 });
  }
}

export async function GET() {
  return NextResponse.json(
    { hint: "POST runtime scan results here from the Tallrig worker with the X-GateTest-Signature header." },
    { status: 405 }
  );
}
