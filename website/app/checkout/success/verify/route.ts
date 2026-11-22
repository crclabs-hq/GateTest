/**
 * GET /checkout/success/verify?session_id=cs_...
 *
 * Read-only server-side check of a Stripe Checkout Session for the post-checkout
 * page. Changes no Stripe configuration; returns only {state, mode, tier}.
 */
import { NextRequest, NextResponse } from "next/server";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { verifyCheckoutSession } = require("../verify-core") as {
  verifyCheckoutSession: (o: { sessionId: unknown; stripeSecretKey: string }) => Promise<{ state: string; mode?: string; tier?: string }>;
};

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const result = await verifyCheckoutSession({
    sessionId: req.nextUrl.searchParams.get("session_id"),
    stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  });
  return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
}
