/**
 * The server half of "Save this scan" (lib/scan-claim.js holds the rules).
 *
 * Every sign-in that finishes (the GitHub, Google and Gluecron callbacks and
 * the email + password login) calls saveClaimOnSignIn() with the email it
 * just signed in and whether the provider verified it. A pending claim cookie
 * becomes a scans row for a VERIFIED email and the caller clears the cookie
 * (cookieStore.delete), whether or not the write landed: the landing page asks
 * GET /api/scans/claim for the truth and offers "Save again" when the row is
 * not there. For an unverified email nothing is written and the answer is
 * "unverified": the caller keeps the cookie, so the claim stays pending until
 * a sign-in whose address is verified.
 */

import { getDb } from "./db";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const claimLib = require("./scan-claim") as {
  CLAIM_COOKIE: string;
  CLAIM_MAX_AGE_SECONDS: number;
  readClaim: (token: string | undefined, secret: string) => { claim?: Claim; error?: string };
  createClaimStore: (sql: unknown) => {
    save: (claim: Claim, email: string) => Promise<{ ok: boolean; id?: string; reason?: string }>;
    state: (scanId: string, email: string) => Promise<ClaimState>;
  };
};

export type ClaimState = "saved" | "not_saved" | "cannot_tell";
export interface Claim { scanId: string; repoUrl: string; scannedAt: string }

export const CLAIM_COOKIE = claimLib.CLAIM_COOKIE;

/** The store over the live database, or null when no DATABASE_URL is set. */
export function claimStore() {
  try {
    return claimLib.createClaimStore(getDb());
  } catch {
    return null; // error-ok — no database configured: callers answer "cannot tell"
  }
}

/**
 * A save never holds up a sign-in: past SAVE_DEADLINE_MS the answer is
 * "failed", the visitor lands anyway, and the landing page asks whether the
 * row arrived (it may still), offering "Save again" if it did not.
 */
const SAVE_DEADLINE_MS = 5_000;

/** Save `claim` for `email`, within the deadline. Never throws. */
export async function saveClaim(claim: Claim, email: string): Promise<boolean> {
  const store = claimStore();
  if (!store) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ ok: false }>((resolve) => { timer = setTimeout(() => resolve({ ok: false }), SAVE_DEADLINE_MS); });
  try {
    const saved = await Promise.race([store.save(claim, email), deadline]);
    return saved.ok === true;
  } finally {
    clearTimeout(timer);
  }
}

/** Set-Cookie for a pending claim, with the session cookie's own flags. */
export function claimCookieHeader(token: string): string {
  return [
    `${CLAIM_COOKIE}=${token}`,
    `Max-Age=${claimLib.CLAIM_MAX_AGE_SECONDS}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    ...(process.env.NODE_ENV === "production" ? ["Secure"] : []),
  ].join("; ");
}

/** The pending claim in this cookie value, or null. */
export function pendingClaim(cookieValue: string | undefined, secret: string): Claim | null {
  if (!cookieValue) return null;
  return claimLib.readClaim(cookieValue, secret).claim ?? null;
}

/**
 * Save the pending claim (if any) for `email`, which must be provider-verified
 * (`emailVerified === true`). Answers what happened so a caller can log it;
 * the response to the visitor never depends on it.
 * `none`: no claim cookie, or one this server did not sign or that expired.
 * `unverified`: a claim is pending but the address is not verified; nothing
 * was written and the cookie must stay.
 */
export async function saveClaimOnSignIn(
  cookieValue: string | undefined,
  email: string,
  emailVerified: boolean,
  secret: string,
): Promise<"none" | "saved" | "failed" | "unverified"> {
  const claim = pendingClaim(cookieValue, secret);
  if (!claim) return "none";
  if (emailVerified !== true) return "unverified";
  return (await saveClaim(claim, email)) ? "saved" : "failed";
}
