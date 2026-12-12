/**
 * POST /api/scan/ci-fix/reconcile (GT-F.104): the CI fixer's runner reports its
 * real usage; only a shortfall over the dispatch estimate is booked, through
 * the one server spend guard. The bearer is CRON_SECRET or the per-run token the
 * dispatch minted (reconcileToken), which only fits its own run and sha.
 */
/* eslint-disable @typescript-eslint/no-require-imports */
import { NextRequest, NextResponse } from "next/server";
import { createHash } from "crypto";
import { readJsonBody } from "../../../../lib/json-body";

const { recordServerSpend, describeNotChecked } = require("../../../../lib/server-spend-guard");
const { CHEAP_MODEL } = require("../../../../lib/engine-models");
const { reconcileServerSpend, reconcileToken, tokenMatches, CI_FIX_ESTIMATED_INPUT_TOKENS, CI_FIX_ESTIMATED_OUTPUT_TOKENS } = require("../../../../../../src/core/ci-fix-spend");

export const runtime = "nodejs";
export const maxDuration = 15;

export async function POST(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "CRON_SECRET not set" }, { status: 503 });
  const auth = req.headers.get("authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const read = await readJsonBody(req, { maxBytes: 4096 });
  if (!read.ok) return NextResponse.json({ error: "invalid or oversized JSON body" }, { status: read.status });
  const body = read.body as Record<string, unknown>;
  const runId = Number(body.runId);
  const headSha = typeof body.headSha === "string" ? body.headSha.toLowerCase() : "";
  if (!tokenMatches(bearer, secret) && !tokenMatches(bearer, reconcileToken(secret, runId, headSha))) {
    return NextResponse.json({ error: "invalid token" }, { status: 401 });
  }
  if (!Number.isInteger(runId) || runId <= 0 || !/^[0-9a-f]{7,64}$/i.test(headSha)) {
    return NextResponse.json({ ok: false, status: "not_checked", reason: "bad_run_identity" }, { status: 400 });
  }
  const out = await reconcileServerSpend({
    recordServerSpend, route: "/api/scan/ci-fix", model: CHEAP_MODEL,
    estimatedInputTokens: CI_FIX_ESTIMATED_INPUT_TOKENS, estimatedOutputTokens: CI_FIX_ESTIMATED_OUTPUT_TOKENS,
    actualInputTokens: body.inputTokens, actualOutputTokens: body.outputTokens,
    sourceEventId: createHash("sha256").update(`ci-fix-reconcile:${runId}:${headSha}`).digest("hex").slice(0, 32),
  });
  if (out.status !== "reconciled") {
    const why = describeNotChecked({ reason: out.reason }).code;
    return NextResponse.json({ ok: false, status: "not_checked", reason: why }, { status: 422 });
  }
  return NextResponse.json({ ok: true, status: "reconciled", bookedUsd: out.bookedUsd, overEstimateUsd: out.overEstimateUsd, capped: out.capped === true });
}
