/**
 * POST /api/playground/share { t: <token> } — verify a playground share link.
 * (A POST body, not ?t=: a token is the size of a result, and a long query
 * string runs into the server's header limit.)
 *
 * The token is the scan result signed by the server that ran it
 * (lib/share-token.js). Answers 200 { result } when the signature holds and
 * the scan is under 48 hours old; otherwise 200 { verdict: "expired" | "invalid" }
 * (it has expired, or is not a token this server signed) — the page then
 * renders nothing from it.
 */

import { NextRequest, NextResponse } from "next/server";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const shareToken = require("@/app/lib/share-token") as {
  verifyShare: (t: string) => { result?: unknown; error?: string };
};

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  let token = "";
  try { token = String(((await req.json()) as { t?: unknown }).t || ""); } catch { /* error-ok — no body is an invalid token, answered below */ }
  const verdict = shareToken.verifyShare(token);
  // A /web or /wp link is signed with the same key but is not a playground result: never rendered here.
  if (verdict.result && (verdict.result as { shareSurface?: unknown }).shareSurface === undefined) {
    return NextResponse.json({ result: verdict.result }, { headers: { "Cache-Control": "private, max-age=300" } });
  }
  // An expired or foreign link is an answer, not a failed request: 200 with a
  // verdict keeps the visitor's console free of network errors (the page maps
  // `verdict` to its own sentence and never prints `error`).
  if (verdict.error === "expired") {
    return NextResponse.json({ verdict: "expired", error: "This shared result has expired. Run a new scan." }, { headers: { "Cache-Control": "no-store" } });
  }
  return NextResponse.json({ verdict: "invalid", error: "This link is not a result GateTest signed. Run a new scan." }, { headers: { "Cache-Control": "no-store" } });
}
