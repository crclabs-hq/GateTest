/**
 * POST /api/scan/ci-fix/reconcile (GT-F.104)
 *
 * The AI CI fixer's runner reports what it really spent. The dispatch already
 * booked the worst-case estimate (../spend-estimate.js); this books only a
 * shortfall (actual above estimate) through the one server spend guard, so the
 * daily ceiling cannot leak. Same bearer guard as /api/scan/ci-fix. Missing or
 * non-numeric usage is answered `not_checked`, never ok.
 */
import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual, createHash } from "crypto";
import { readJsonBody } from "../../../../lib/json-body";

const { describeNotChecked } = require("../../../../lib/server-spend-guard") as {
  describeNotChecked: (check: { reason?: string }) => { code: string; message: string };
};
const { CHEAP_MODEL } = require("../../../../lib/engine-models") as { CHEAP_MODEL: string };
const { reconcileServerSpend } = require("../reconcile-spend") as {
  reconcileServerSpend: (opts: Record<string, unknown>) => Promise<{
    status: string; reason?: string; bookedUsd: number; overEstimateUsd: number;
  }>;
};
const { CI_FIX_ESTIMATED_INPUT_TOKENS, CI_FIX_ESTIMATED_OUTPUT_TOKENS } = require("../spend-estimate") as {
  CI_FIX_ESTIMATED_INPUT_TOKENS: number; CI_FIX_ESTIMATED_OUTPUT_TOKENS: number;
};

export const runtime = "nodejs";
export const maxDuration = 15;

const MAX_BODY_BYTES = 4 * 1024;

export async function POST(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not set" }, { status: 503 });
  const auth = req.headers.get("authorization") || "";
  const a = Buffer.from(auth.startsWith("Bearer ") ? auth.slice(7) : "", "utf-8");
  const b = Buffer.from(cronSecret, "utf-8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return NextResponse.json({ error: "invalid token" }, { status: 401 });
  }
  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json({ error: read.status === 413 ? "Request body too large" : "invalid JSON body" }, { status: read.status });
  }
  const body = read.body as Record<string, unknown>;
  const runId = Number(body.runId);
  const headSha = typeof body.headSha === "string" ? body.headSha : "";
  if (!Number.isInteger(runId) || runId <= 0 || !/^[0-9a-f]{7,64}$/i.test(headSha)) {
    return NextResponse.json({ ok: false, status: "not_checked", reason: "bad_run_identity" }, { status: 400 });
  }
  const sourceEventId = createHash("sha256").update(`ci-fix-reconcile:${runId}:${headSha}`).digest("hex").slice(0, 32);
  const out = await reconcileServerSpend({
    route: "/api/scan/ci-fix",
    model: CHEAP_MODEL,
    estimatedInputTokens: CI_FIX_ESTIMATED_INPUT_TOKENS,
    estimatedOutputTokens: CI_FIX_ESTIMATED_OUTPUT_TOKENS,
    actualInputTokens: body.inputTokens,
    actualOutputTokens: body.outputTokens,
    sourceEventId,
  });
  if (out.status !== "reconciled") {
    const { code } = describeNotChecked({ reason: out.reason });
    return NextResponse.json({ ok: false, status: "not_checked", reason: code }, { status: 422 });
  }
  return NextResponse.json({ ok: true, status: "reconciled", bookedUsd: out.bookedUsd, overEstimateUsd: out.overEstimateUsd });
}
