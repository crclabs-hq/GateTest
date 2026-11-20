/**
 * Rate limits on the console control plane (ADR-015 section 6.1, A29, GT-F.208).
 *
 * Search and actions are limited per console SESSION, the sign-in bridge per
 * client address (`clientKey`, the one definition of the client). The key is
 * server-derived (the session id the authz layer resolved, or the trusted
 * address), never a header or body value the client writes.
 *
 * Counts live in Postgres through the existing limiter (`dbLimiter` in
 * app/lib/db-rate-limit.js, the `rate_limit_windows` table). Every limiter
 * here is called with failMode "closed": a limiter store that cannot count
 * REFUSES (503 not_checked), it never admits. With no DATABASE_URL at all
 * (local, preview) the limiter's own documented per-instance fallback applies.
 * No state is kept in this file.
 */

import { NextResponse } from "next/server";
import { clientKey } from "@lib/client-ip";
import { rateLimitResponse } from "@lib/rate-limit";
import { dbLimiter } from "@/app/lib/db-rate-limit";

/** Windows, one definition: 30 a minute per session for search and for actions; 10 a minute per address for sign-in. */
export const CONTROL_WINDOWS = {
  search: { windowMs: 60_000, maxRequests: 30 },
  action: { windowMs: 60_000, maxRequests: 30 },
  signin: { windowMs: 60_000, maxRequests: 10 },
} as const;

export type ControlRateKind = keyof typeof CONTROL_WINDOWS;

type Deps = Pick<NonNullable<Parameters<typeof dbLimiter>[0]>, "getSql" | "now">;

const NO_STORE = { "cache-control": "no-store" } as const;

/** Build the three limiters. Deps are a test seam; the default is Neon over DATABASE_URL. */
export function makeControlRate(deps: Deps = {}) {
  const limiters = {
    search: dbLimiter({ namespace: "control-search", preset: CONTROL_WINDOWS.search, failMode: "closed", ...deps }),
    action: dbLimiter({ namespace: "control-action", preset: CONTROL_WINDOWS.action, failMode: "closed", ...deps }),
    signin: dbLimiter({ namespace: "control-signin", preset: CONTROL_WINDOWS.signin, failMode: "closed", ...deps }),
  };

  /** null when the request may proceed, else the response to return (429 with a retry time, or 503 not_checked). */
  return async function enforce(kind: ControlRateKind, key: string): Promise<NextResponse | null> {
    if (!key) return refusal503(1); // no key to count against is not "unlimited"
    const result = await limiters[kind].limiter.check(key);
    if (result.allowed) return null;
    const resp = rateLimitResponse(result, CONTROL_WINDOWS[kind].maxRequests);
    const retryAfter = Number((resp.body as { retryAfter?: number }).retryAfter) || 1;
    if (result.failedClosed) return refusal503(retryAfter);
    return NextResponse.json(
      { error: "rate_limited", state: "rate_limited", retryAfter },
      { status: 429, headers: { ...NO_STORE, ...resp.headers } },
    );
  };
}

function refusal503(retryAfter: number): NextResponse {
  return NextResponse.json(
    { error: "not_checked", state: "not_checked", reason: "the rate-limit store could not count this request: refused", retryAfter },
    { status: 503, headers: { ...NO_STORE, "Retry-After": String(retryAfter) } },
  );
}

const shared = makeControlRate();

/** Limit one console session's search or action calls. */
export function limitSession(kind: "search" | "action", sessionId: string) {
  return shared(kind, `session:${sessionId}`);
}

/** Limit the sign-in bridge per client address. */
export function limitSignin(req: Request) {
  return shared("signin", `ip:${clientKey(req)}`);
}
