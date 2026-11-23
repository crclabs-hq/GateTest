/**
 * GET /checkout/success/verify?session_id=cs_...
 *
 * Read-only server-side check of a Stripe Checkout Session for the post-checkout
 * page. Changes no Stripe configuration; returns only {state, mode, tier}.
 * Malformed id: 400, no Stripe call. Per-client and global limits live in the
 * shared database and fail CLOSED (503 "not checked"): an unmetered request
 * would spend our Stripe API quota. Limit and timeout reasoning: verify-core.js.
 */
import { NextRequest, NextResponse } from "next/server";
import { dbLimiter } from "@/app/lib/db-rate-limit";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const core = require("../verify-core") as {
  handleVerifyRequest: (o: Record<string, unknown>) => Promise<{ status: number; body: object; headers: Record<string, string> }>;
  PER_CLIENT_LIMIT: { windowMs: number; maxRequests: number };
  GLOBAL_LIMIT: { windowMs: number; maxRequests: number };
};

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const clientLimiter = dbLimiter({ namespace: "checkout-verify-client", preset: core.PER_CLIENT_LIMIT, failMode: "closed" });
const globalLimiter = dbLimiter({ namespace: "checkout-verify-global", preset: core.GLOBAL_LIMIT, failMode: "closed" });

export async function GET(req: NextRequest) {
  const out = await core.handleVerifyRequest({
    sessionId: req.nextUrl.searchParams.get("session_id"),
    req,
    clientLimiter,
    globalLimiter,
    stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  });
  return NextResponse.json(out.body, { status: out.status, headers: out.headers });
}
