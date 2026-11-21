/**
 * POST /api/web/share { t: <token>, surface?: "web" | "wp" } — verify a /web or /wp share link.
 *
 * The token is the scan result signed by the server that ran it
 * (lib/web-scan-share.js over lib/share-token.js, the playground's signer).
 * 200 { result } when the signature holds, the scan is under 48 h old and the
 * link was minted for this surface; 410 when it expired; 400 for anything else
 * (unsigned, edited, another surface). The page renders a result only from a 200.
 * A POST body, not ?t=: a token is the size of a result.
 */

import { NextRequest, NextResponse } from "next/server";
import { dbLimiter } from "@/app/lib/db-rate-limit";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const share = require("@/app/lib/web-scan-share") as {
  decodeShareData: (t: string, surface: string) => Record<string, unknown> | null;
  shareFailure: (t: string, surface: string) => string | null;
};

export const dynamic = "force-dynamic";

/** A token is a trimmed scan result (web-scan-share.js caps it near 12 KB); anything past this is not one. */
const MAX_BODY_BYTES = 64 * 1024;
// Verifying is an HMAC over the body, cheap but unauthenticated: the shared limiter, generous for a person opening links.
const limiter = dbLimiter({ namespace: "web-share", preset: { windowMs: 60_000, maxRequests: 60 }, failMode: "open" });

export async function POST(req: NextRequest) {
  const rl = await limiter.guard(req);
  if (!rl.allowed) {
    return NextResponse.json(rl.body, { status: rl.status ?? 429, headers: rl.headers as Record<string, string> });
  }
  if (Number(req.headers.get("content-length") || 0) > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "This link is not a result GateTest signed. Run a new scan." }, { status: 413 });
  }
  let token = "";
  let surface = "web";
  try {
    const raw = await req.text();
    if (raw.length > MAX_BODY_BYTES) return NextResponse.json({ error: "This link is not a result GateTest signed. Run a new scan." }, { status: 413 });
    const body = JSON.parse(raw) as { t?: unknown; surface?: unknown };
    token = String(body.t || "");
    if (body.surface === "wp") surface = "wp";
  } catch { /* error-ok — no body is an invalid token, answered below */ }
  const result = share.decodeShareData(token, surface);
  if (result) return NextResponse.json({ result }, { headers: { "Cache-Control": "private, max-age=300" } });
  if (share.shareFailure(token, surface) === "expired") {
    return NextResponse.json({ error: "This shared result has expired. Run a new scan." }, { status: 410 });
  }
  return NextResponse.json({ error: "This link is not a result GateTest signed. Run a new scan." }, { status: 400 });
}
