/**
 * The one admin gate for API routes.
 *
 *   const refused = requireAdminRouteAsync(req, { mutating: true });
 *   if (refused) return refused;
 *
 * A request is the admin when EITHER
 *   - isAdminRequestAsync(req) (lib/admin-auth.ts) — the admin session cookie
 *     (live in admin_sessions), or the same HMAC token in `X-Admin-Token` for server-to-server
 *     calls; or
 *   - getAdminLoginFromCookiesAsync(req.cookies) (lib/admin-session.ts) — the
 *     GitHub OAuth admin session on the allowlist, a customer sign-in whose
 *     provider-verified email is on the allowlist (lib/admin-allowlist.ts),
 *     or the password sign-in session.
 * Those are the same two answers the /admin pages use to decide whether to
 * render, so a page that renders never gets a 401 from its own API.
 *
 * `mutating` adds the same-origin check the password and secrets routes use
 * (csrfOk in lib/password-auth-http.ts): the admin cookie is SameSite=Lax,
 * which still rides a top-level cross-site navigation, so every write — and
 * every read that spends paid API budget — must come from this site. When
 * the option is left out it follows the method: anything other than
 * GET / HEAD / OPTIONS is treated as mutating.
 *
 * Every refusal is JSON with `cache-control: no-store`:
 *   401 { error: "unauthorized" }  — not signed in as the admin
 *   403 { error: "cross_origin" }  — admin, but a write from another origin
 *
 * History: three routes (the HN poll and draft, the SEO submit; now the launch actions, ADR-015 A18)
 * checked only that a cookie named `gatetest_admin` EXISTED — any value
 * passed, and the real cookie is `gt_admin`, so the owner was locked out
 * while anyone could spend the paid API budget. Two dozen more carried their
 * own copy of the two-method check. They all call this now, and
 * tests/admin-route-guard.test.js keeps it that way.
 */

import { NextRequest, NextResponse } from "next/server";
import { isAdminRequestAsync } from "./admin-auth";
import { adminStepUpBindingAsync, getAdminLoginFromCookiesAsync } from "./admin-session";
import { csrfOk } from "./password-auth-http";
import { FRESH_COOKIE_NAME, freshKey, verifyFreshToken } from "./secrets/step-up";

const NO_STORE = { "cache-control": "no-store" } as const;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The body of every refusal. */
export type AdminRefusal = { error: "unauthorized" | "cross_origin" | "step_up_required"; reason?: string };

export interface AdminRouteOptions {
  /** Run the same-origin check. Defaults to true for any non-GET/HEAD/OPTIONS method. */
  mutating?: boolean;
  /**
   * Also require step-up proof: the `gt_admin_fresh` cookie only POST
   * /api/admin/step-up mints (lib/secrets/step-up.js, the one mechanism the
   * secrets panel uses). Refused 403 { error: "step_up_required", reason }.
   * For destructive actions and anything that mints a credential.
   */
  fresh?: boolean;
}

/** True when the request carries a valid admin credential (either method). */
export async function isAdminRouteRequestAsync(req: NextRequest): Promise<boolean> {
  return await isAdminRequestAsync(req) || Boolean(await getAdminLoginFromCookiesAsync(req.cookies));
}

/**
 * Who the admin is, for routes that record it (e.g. watches.owner_login):
 * the GitHub login of an OAuth admin session, the email of an allowlisted
 * customer sign-in, else "admin" (password cookie or the internal token). Call only after requireAdminRouteAsync has passed.
 */
export async function adminLoginOfAsync(req: NextRequest): Promise<string> {
  return await getAdminLoginFromCookiesAsync(req.cookies) || "admin";
}

/** A no-store JSON refusal. */
function refuse(error: AdminRefusal["error"], status: number, reason?: string): NextResponse<AdminRefusal> {
  return NextResponse.json(reason ? { error, reason } : { error }, { status, headers: NO_STORE });
}

/**
 * Gate an admin API route. Returns the response to send when refused, or
 * null when the caller is the admin (and, for writes, same-origin).
 */
export async function requireAdminRouteAsync(req: NextRequest, opts: AdminRouteOptions = {}): Promise<NextResponse<AdminRefusal> | null> {
  if (!await isAdminRouteRequestAsync(req)) return refuse("unauthorized", 401);
  const mutating = opts.mutating ?? !SAFE_METHODS.has(String(req.method || "GET").toUpperCase());
  if (mutating && !csrfOk(req)) return refuse("cross_origin", 403);
  if (opts.fresh) {
    const verdict = verifyFreshToken(req.cookies.get(FRESH_COOKIE_NAME)?.value || "", freshKey(process.env), await adminStepUpBindingAsync(req.cookies), Date.now());
    if (!verdict.ok) return refuse("step_up_required", 403, verdict.reason);
  }
  return null;
}
