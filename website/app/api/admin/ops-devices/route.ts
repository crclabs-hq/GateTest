/**
 * GET    /api/admin/ops-devices           — the paired phones (id, name, dates; never a token, hash or key)
 * DELETE /api/admin/ops-devices?id=<id>   — revoke one: its token stops working at once
 *
 * Admin-gated like every /api/admin/* route (requireAdminRouteAsync); the phone's
 * own endpoints are under /api/admin/app/**.
 */

import { NextRequest } from "next/server";
import { requireAdminRouteAsync, adminLoginOfAsync } from "@/app/lib/admin-guard";
import { openOpsDb, opsJson } from "@/app/lib/ops-app/http";
import { listDevices, revokeDevice, audit } from "@/app/lib/ops-app/device-store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req);
  if (refused) return refused;
  const sql = await openOpsDb();
  if (!sql) return opsJson({ error: "store unavailable", code: "store_unavailable" }, 503);
  try {
    return opsJson({ devices: await listDevices(sql) });
  } catch {
    return opsJson({ error: "could not read devices", code: "store_unavailable" }, 503);
  }
}

export async function DELETE(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true, fresh: true });
  if (refused) return refused;
  const id = new URL(req.url).searchParams.get("id") || "";
  if (!id) return opsJson({ error: "id is required", code: "bad_request" }, 400);
  const sql = await openOpsDb();
  if (!sql) return opsJson({ error: "store unavailable", code: "store_unavailable" }, 503);
  try {
    const revoked = await revokeDevice(sql, id);
    await audit(sql, { deviceId: id, action: "revoke", target: await adminLoginOfAsync(req), outcome: revoked ? "ok" : "not_found" });
    return revoked ? opsJson({ revoked: true }) : opsJson({ error: "no such live device", code: "not_found" }, 404);
  } catch {
    return opsJson({ error: "could not revoke", code: "store_unavailable" }, 503);
  }
}
