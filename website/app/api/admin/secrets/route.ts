/**
 * GET /api/admin/secrets — the secrets panel listing.
 *
 * Admin-only, no-store, audited. Every catalogue name (app/lib/env-catalogue.js)
 * is listed even when missing; names stored in the panel but unknown to the
 * catalogue are appended as tier "custom". Values never appear — only state,
 * source, shadowing, an 8-hex fingerprint and the cached liveness result.
 * This route never calls a vendor; only POST …/[name]/verify does.
 *
 * `source` is Tallrig, the source of truth for runtime secrets (GT-F.96): what
 * the box's last pull recorded, read from its status file. Names, fingerprints
 * and reasons only; every row also carries `origin` (where its live value
 * comes from). No value from a pull ever passes through here.
 */

import { NextRequest } from "next/server";
import { actorOfAsync, appEnvMap, auditQuietly, requireAdminAsync, noStoreJson, openStore, paths } from "@/app/lib/secrets/http";
import { buildListing, unavailableStore } from "@/app/lib/secrets/panel";
import { withTallrigSource } from "@/app/lib/secrets/tallrig-source";
import { PLATFORM_SITE_URL } from "@/app/lib/platform-config";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const refused = await requireAdminAsync(req);
  if (refused) return refused;
  const store = openStore();
  const runtimeEnv = process.env as Record<string, string | undefined>;
  const appEnv = appEnvMap();
  const listing = await buildListing({
    store: store || unavailableStore("database_url_missing"),
    runtimeEnv,
    appEnv,
    unitEnvFile: paths().unitEnvFile,
  });
  const body = withTallrigSource(listing, { env: process.env, runtimeEnv, appEnv, siteUrl: PLATFORM_SITE_URL });
  await auditQuietly(store, { ...await actorOfAsync(req), action: "list", outcome: "ok", detail: `items=${body.items.length}` });
  return noStoreJson(body);
}
