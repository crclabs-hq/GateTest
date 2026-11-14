/**
 * The admin privilege for MUTATING public routes (GT-F.111).
 *
 * `isAdminRequestAsync` accepts the `gt_admin` cookie, which a browser attaches to
 * any request, including one a hostile page makes cross-site. On a route that
 * spends money or runs a forensic tier that is a CSRF. So the cookie counts
 * only with the one same-origin check (`csrfOk`, fail-closed). The
 * `X-Admin-Token` header is a custom header a cross-site page cannot send
 * without a preflight, so server-to-server callers (no Origin) are unchanged.
 * A cross-origin cookie request is NOT refused: it is simply not admin, the
 * same as an anonymous caller, because these routes are public.
 */

import type { NextRequest } from "next/server";
import { adminCredentialKindAsync } from "./admin-auth";
import { getAdminLoginFromCookiesAsync } from "./admin-session";
import { csrfOk } from "./password-auth-http";

export async function isAdminRequestSameOriginAsync(req: NextRequest): Promise<boolean> {
  const kind = await adminCredentialKindAsync(req);
  if (kind === "token") return true;
  if (kind === "cookie") return csrfOk(req);
  // The second answer to "who is the admin": a customer sign-in whose
  // provider-verified e-mail is on the allowlist. The /admin pages and
  // requireAdminRouteAsync already honour it (getAdminLoginFromCookiesAsync is
  // the one definition), so an admin the page lets in is no longer charged by
  // the very route its tab calls (AUDIT-4). A cookie, so the same-origin check.
  if (await getAdminLoginFromCookiesAsync(req.cookies)) return csrfOk(req);
  return false;
}
