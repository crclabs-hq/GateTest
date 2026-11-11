/**
 * Route-side wrappers for paid sessions: map the pure decision (paid-session.js)
 * and the atomic claim (paid-session-claims.js) onto HTTP answers, so the routes
 * add a few lines each instead of the logic. A refusal is returned as is.
 */

import { NextResponse } from "next/server";
import { getDb } from "./db";

/* eslint-disable @typescript-eslint/no-require-imports */
const { decidePaidSession } = require("./paid-session") as {
  decidePaidSession: (p: { capability: string; session: PaidSessionFacts; target: { repoUrl?: string; url?: string } }) =>
    { ok: true; tier: string; targetKey: string; target?: { host: string; owner: string; name: string } } | { ok: false; reason: string; message: string };
};
const claims = require("./paid-session-claims") as {
  claim: (sql: unknown, p: ClaimKey & { targetKey: string; tier?: string | null }) => Promise<
    { state: "won"; attempts: number } | { state: "refused"; reason: string } | { state: "not_checked"; reason: string }>;
  complete: (sql: unknown, p: ClaimKey & { ref?: string | null }) => Promise<boolean>;
  markDelivering: (sql: unknown, p: ClaimKey) => Promise<boolean>;
  release: (sql: unknown, p: ClaimKey & { countAttempt?: boolean }) => Promise<boolean>;
  stateOf: (sql: unknown, p: ClaimKey) => Promise<{ state: string }>;
};
/* eslint-enable @typescript-eslint/no-require-imports */

export type PaidSessionFacts = { paid?: boolean; tier?: string; repoUrl?: string; targetUrl?: string };
export type ClaimKey = { sessionId: string; kind: "scan" | "fix" };
type Json = ReturnType<typeof NextResponse.json>;

const STATUS: Record<string, number> = { not_paid: 402, tier_not_entitled: 403, metadata_missing: 403, target_invalid: 400, target_mismatch: 403, unknown_capability: 403 };

/** Is this session allowed to do `capability` to this repository? Refuses with 4xx and a fixed reason code. */
export function bindPaidSession(capability: "scan" | "fix", session: PaidSessionFacts, repoUrl: string):
  { ok: true; tier: string; targetKey: string; target?: { host: string; owner: string; name: string } } | { ok: false; response: Json } {
  const d = decidePaidSession({ capability, session, target: { repoUrl } });
  if (d.ok) return d;
  return { ok: false, response: NextResponse.json({ error: d.message, reason: d.reason }, { status: STATUS[d.reason] ?? 403 }) };
}

const sqlOrNull = (): unknown => { try { return getDb(); } catch { return null; } }; // error-ok: no database is "not checked" below

const REFUSED: Record<string, { status: number; error: string }> = {
  already_used: { status: 409, error: "This purchase has already been used. Start a new one to run again." },
  in_progress: { status: 409, error: "A run for this purchase is already in progress. Its result will appear on your scan page." },
  delivery_unconfirmed: { status: 409, error: "We could not confirm whether the fix for this purchase was delivered. Contact support: do not run it again." },
  attempts_exhausted: { status: 409, error: "This purchase has used all of its retries. Contact support and we will sort it out." },
  other_target: { status: 403, error: "This checkout session was bought for a different target." },
};

/** Claim the session for one run, atomically, BEFORE any work starts. */
export async function claimPaidRun(key: ClaimKey, targetKey: string, tier: string | null):
  Promise<{ ok: true } | { ok: false; reason: string; response: Json }> {
  const sql = sqlOrNull();
  const r = sql ? await claims.claim(sql, { ...key, targetKey, tier }) : { state: "not_checked" as const, reason: "no database" };
  if (r.state === "won") return { ok: true };
  if (r.state === "refused") {
    const m = REFUSED[r.reason] ?? { status: 409, error: "This purchase cannot be used right now." };
    return { ok: false, reason: r.reason, response: NextResponse.json({ error: m.error, reason: r.reason, status: "failed" }, { status: m.status }) };
  }
  return { ok: false, reason: "not_checked", response: NextResponse.json({ error: "Your purchase could not be verified right now. Nothing was run; try again in a minute.", reason: "not_checked", status: "failed" }, { status: 503 }) };
}

/** Close the claim after the run: delivered keeps it spent, a recorded failure frees it for a retry. */
export async function settlePaidRun(key: ClaimKey, outcome: "delivered" | "failed" | "refused_before_work", ref: string | null = null): Promise<void> {
  const sql = sqlOrNull();
  if (!sql) { console.error("[GateTest] paid-run settle: no database; the claim lapses on its own"); return; }
  const ok = outcome === "delivered" ? await claims.complete(sql, { ...key, ref }) : await claims.release(sql, { ...key, countAttempt: outcome === "failed" });
  if (!ok) console.error(`[GateTest] paid-run settle (${outcome}) could not update the claim for ${key.sessionId.slice(0, 12)}...`);
}

/** Mark the claim 'delivering' just before the first write to the customer's repository; false means do not write. */
export async function markPaidDelivering(key: ClaimKey): Promise<boolean> {
  const sql = sqlOrNull();
  return sql ? claims.markDelivering(sql, key) : false;
}

export const paidClaimState = async (key: ClaimKey): Promise<{ state: string }> => {
  const sql = sqlOrNull();
  return sql ? claims.stateOf(sql, key) : { state: "not_checked" };
};

/**
 * How a finished fix run settles its claim. Only a created PR spends the purchase.
 * A refusal before any work (400/401/403/503: bad input, no credential) frees it
 * without using a retry; every other end (no fixes, provider down, crash, a branch
 * with no PR) is a recorded failure the customer may retry.
 */
export async function fixRunOutcome(res: Response): Promise<{ outcome: "delivered" | "failed" | "refused_before_work"; ref: string | null }> {
  if ([400, 401, 403, 503].includes(res.status)) return { outcome: "refused_before_work", ref: null };
  if (res.status !== 200) return { outcome: "failed", ref: null };
  try {
    const body = (await res.clone().json()) as { status?: string; prUrl?: string };
    return body.status === "pr_created" ? { outcome: "delivered", ref: typeof body.prUrl === "string" ? body.prUrl.slice(0, 500) : null } : { outcome: "failed", ref: null };
  } catch { // error-ok: a body that cannot be read is not a delivered PR
    return { outcome: "failed", ref: null };
  }
}
