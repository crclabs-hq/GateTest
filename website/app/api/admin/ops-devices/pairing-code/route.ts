/**
 * POST /api/admin/ops-devices/pairing-code — mint a pairing code for the Ops app.
 *
 * Admin-gated and same-origin checked. The code is 8 characters, single use,
 * valid ten minutes, and stored only as a sha256. It is shown to the admin
 * once, in this response.
 */

import { NextRequest } from "next/server";
import { requireAdminRouteAsync, adminLoginOfAsync } from "@/app/lib/admin-guard";
import { openOpsDb, opsJson } from "@/app/lib/ops-app/http";
import { createPairingCode, audit } from "@/app/lib/ops-app/device-store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true, fresh: true });
  if (refused) return refused;
  const sql = await openOpsDb();
  if (!sql) return opsJson({ error: "store unavailable", code: "store_unavailable" }, 503);
  try {
    const login = await adminLoginOfAsync(req);
    const { code, expiresAt } = await createPairingCode(sql, { createdBy: login });
    await audit(sql, { action: "pairing_code", target: login, outcome: "minted" });
    return opsJson({ code, expiresAt });
  } catch {
    return opsJson({ error: "could not mint a code", code: "store_unavailable" }, 503);
  }
}
