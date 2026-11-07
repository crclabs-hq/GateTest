/**
 * GET /api/admin/secrets — the secrets panel listing.
 *
 * Admin-only, no-store, audited. Every catalogue name (app/lib/env-catalogue.js)
 * is listed even when missing; names stored in the panel but unknown to the
 * catalogue are appended as tier "custom". Values never appear — only state,
 * source, shadowing, an 8-hex fingerprint and the cached liveness result.
 * This route never calls a vendor; only POST …/[name]/verify does.
 *
 * GateTest's own vault is the only source of truth for its runtime secrets
 * (ADR-007); nothing is pulled from another platform.
 */

import { NextRequest } from "next/server";
import { actorOfAsync, appEnvMap, auditQuietly, requireAdminAsync, noStoreJson, errorResponse, openStore, paths } from "@/app/lib/secrets/http";
import { buildListing, unavailableStore } from "@/app/lib/secrets/panel";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const refused = await requireAdminAsync(req);
  if (refused) return refused;
  const store = openStore();
  const runtimeEnv = process.env as Record<string, string | undefined>;
  const appEnv = appEnvMap();
  let listing;
  try {
    listing = await buildListing({
      store: store || unavailableStore("database_url_missing"),
      runtimeEnv,
      appEnv,
      unitEnvFile: paths().unitEnvFile,
    });
  } catch (err) {
    return errorResponse(err);
  }
  await auditQuietly(store, { ...await actorOfAsync(req), action: "list", outcome: "ok", detail: `items=${listing.items.length}` });
  return noStoreJson(listing);
}
