/**
 * "Save this scan" (onboarding audit 05-synthesis.md PR 6).
 *
 * POST /api/scans/claim  { t: <share token> }   (fetch from the result page)
 *   400 { state: "invalid" }   not a result this server signed
 *   410 { state: "expired" }   older than the share window
 *   503 { state: "unavailable" } sign-in is not set up here (no SESSION_SECRET)
 *   403 { state: "forbidden" } cross-site request
 *   Signed in:  200 { state: "saved", scanId } or 503 { state: "cannot_tell", scanId }
 *               (403 { state: "email_not_verified" } when the session's address is not verified: nothing is written)
 *   Anonymous:  200 { state: "pending", scanId, login } and the claim cookie;
 *               `login` is /login?next=/playground?saved=<scanId>, so the
 *               sign-in lands back on this result.
 *
 * GET /api/scans/claim?id=<scanId>
 *   200 { state: "saved" | "not_saved" | "cannot_tell", pending }
 *   401 { state: "signed_out", pending } when nobody is signed in;
 *   403 { state: "email_not_verified", pending } when the session's address is not verified.
 *   `pending` says a claim for this scan is waiting in this browser.
 *
 * The share token is verified here and nowhere else; what travels on is the
 * compact claim (lib/scan-claim.js says why).
 */

import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { trackFunnel } from "@/app/lib/adoption-track";
import { csrfOk, sessionSecret } from "@/app/lib/password-auth-http";
import { emailNotVerified, sessionAccount } from "@/app/lib/verified-account";
import { CLAIM_COOKIE, claimCookieHeader, claimStore, pendingClaim, saveClaim, type Claim } from "@/app/lib/scan-claim-server";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const shareToken = require("@/app/lib/share-token") as {
  verifyShare: (t: string) => { result?: unknown; error?: string };
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const claimLib = require("@/app/lib/scan-claim") as {
  SCAN_ID_RE: RegExp;
  claimFromResult: (r: unknown) => Claim | null;
  signClaim: (claim: unknown, secret: string) => string | null;
};

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const answer = (status: number, body: Record<string, unknown>) =>
  NextResponse.json(body, { status, headers: NO_STORE });

/** Where an anonymous saver signs in: back to this result afterwards. */
function loginFor(scanId: string): string {
  return `/login?next=${encodeURIComponent(`/playground?saved=${scanId}`)}`;
}

export async function POST(req: NextRequest) {
  if (!csrfOk(req)) return answer(403, { state: "forbidden" });
  const secret = sessionSecret();
  if (!secret) return answer(503, { state: "unavailable" });

  let token = "";
  try { token = String(((await req.json()) as { t?: unknown }).t || ""); } catch { /* error-ok — no body is an invalid token, answered below */ }
  const verdict = shareToken.verifyShare(token);
  if (verdict.error === "expired") return answer(410, { state: "expired" });
  const claim = verdict.result ? claimLib.claimFromResult(verdict.result) : null;
  if (!claim) return answer(400, { state: "invalid" });

  const account = await sessionAccount();
  // A signed-in session whose address is not verified writes nothing into that address's dashboard.
  if (account.state === "unverified") return emailNotVerified({ state: "email_not_verified" });
  if (account.state === "verified") {
    const email = account.email;
    if (!(await saveClaim(claim, email))) return answer(503, { state: "cannot_tell", scanId: claim.scanId });
    // GT-D.1: playground -> claim. Booked once per scan, whichever door it came through.
    await trackFunnel(req, "claim", { kind: "scan", id: claim.scanId });
    return answer(200, { state: "saved", scanId: claim.scanId });
  }

  const signed = claimLib.signClaim(claim, secret);
  if (!signed) return answer(503, { state: "unavailable" });
  await trackFunnel(req, "claim", { kind: "scan", id: claim.scanId });
  const res = answer(200, { state: "pending", scanId: claim.scanId, login: loginFor(claim.scanId) });
  res.headers.set("Set-Cookie", claimCookieHeader(signed));
  return res;
}

export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id") || "";
  if (!claimLib.SCAN_ID_RE.test(id)) return answer(400, { state: "invalid" });
  const cookieStore = await cookies();
  const pending = pendingClaim(cookieStore.get(CLAIM_COOKIE)?.value, sessionSecret())?.scanId === id;
  const account = await sessionAccount();
  if (account.state === "signed_out") return answer(401, { state: "signed_out", pending });
  if (account.state === "unverified") return emailNotVerified({ state: "email_not_verified", pending });
  const store = claimStore();
  const state = store ? await store.state(id, account.email) : "cannot_tell";
  return answer(200, { state, pending });
}
