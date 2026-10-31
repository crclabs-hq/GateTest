/**
 * POST /api/support/inbound — inbound support mail becomes a ticket for a
 * person (GT-F.12). Flag-gated (GATETEST_SUPPORT_INBOUND_ENABLED=1), bearer or
 * HMAC authenticated (GATETEST_SUPPORT_INBOUND_SECRET). All logic and the
 * contract are in lib/support/inbound.js. No auto-reply is sent.
 */
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const inbound = require("@/app/lib/support/inbound");

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  // Flag off: answer before reading the body or touching anything.
  if (!inbound.inboundEnabled(process.env)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  let rawBody = "";
  try {
    rawBody = await req.text();
  } catch {
    return NextResponse.json({ error: "malformed: cannot read body" }, { status: 400 });
  }
  const result = await inbound.handleInbound({
    rawBody,
    authorization: req.headers.get("authorization"),
    signature: req.headers.get("x-signal-signature"),
    env: process.env,
    getSql: () => getDb(),
  });
  return NextResponse.json(result.body, { status: result.status });
}
