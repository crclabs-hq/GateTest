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
import { readJsonBody } from "@/app/lib/json-body";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const shareToken = require("@/app/lib/share-token") as {
  verifyShare: (t: string) => { result?: unknown; error?: string };
};

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024;

export async function POST(req: NextRequest) {
  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok && read.status === 413) {
    return NextResponse.json({ error: "Request body too large" }, { status: 413, headers: { "Cache-Control": "no-store" } });
  }
  const token = read.ok ? String((read.body as { t?: unknown }).t || "") : "";
  const verdict = shareToken.verifyShare(token);
  if (verdict.result) {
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
