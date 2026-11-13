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
import { csrfOk } from "./password-auth-http";

export async function isAdminRequestSameOriginAsync(req: NextRequest): Promise<boolean> {
  const kind = await adminCredentialKindAsync(req);
  if (kind === "token") return true;
  if (kind === "cookie") return csrfOk(req);
  return false;
}
