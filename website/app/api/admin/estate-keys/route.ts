/**
 * Admin estate keys: complimentary No-Slop (licensed-module) API keys for
 * estate products, issued without Stripe (Craig 2026-11-05, ADR-011).
 *
 * GET    /api/admin/estate-keys          list, masked (hint, org, label, source, status)
 * POST   /api/admin/estate-keys          body { org, label }; the key is in THIS response only
 * DELETE /api/admin/estate-keys?id=<id>  revoke
 *
 * Admin session + same-origin + step-up on every write. Each issue and revoke
 * is written to the hash-chained admin audit trail (the key value never).
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { getDb } from "@/app/lib/db";
import { actorOfAsync, auditQuietly, openStore } from "@/app/lib/secrets/http";
const store = require("@/app/lib/no-slop-gate-store");

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" } as const;
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

function database(): ReturnType<typeof getDb> | null {
  try {
    return getDb();
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req);
  if (refused) return refused;
  const sql = database();
  if (!sql) return json({ error: "database not configured" }, 503);
  try {
    return json({ keys: await store.listComplimentary(sql) });
  } catch {
    return json({ error: "could not read estate keys" }, 500);
  }
}

export async function POST(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true, fresh: true });
  if (refused) return refused;
  let body: { org?: unknown; label?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }
  const org = store.normalizeOwnerScope(body.org);
  const label = typeof body.label === "string" ? body.label.trim() : "";
  if (!org) return json({ error: "org must be an owner (acme) or host/owner (github.com/acme)" }, 400);
  if (!label) return json({ error: "label is required" }, 400);
  const sql = database();
  if (!sql) return json({ error: "database not configured" }, 503);
  const { actor, ip } = await actorOfAsync(req);
  try {
    const issued = await store.issueComplimentary(sql, { org, label, issuedBy: actor });
    await auditQuietly(openStore(), { actor, action: "estate_key_issue", name: issued.id, ip, outcome: "ok", detail: `${issued.ownerScope} ${issued.keyHint}` });
    return json({
      ok: true,
      id: issued.id,
      org: issued.ownerScope,
      label: issued.label,
      keyHint: issued.keyHint,
      plaintext_key: issued.apiKey,
      warning: "Save this key now. It will not be shown again; only its hash is stored.",
    });
  } catch {
    return json({ error: "could not issue the key" }, 500);
  }
}

export async function DELETE(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true, fresh: true });
  if (refused) return refused;
  const id = new URL(req.url).searchParams.get("id") || "";
  const sql = database();
  if (!sql) return json({ error: "database not configured" }, 503);
  const { actor, ip } = await actorOfAsync(req);
  try {
    const revoked = await store.revokeComplimentary(sql, id);
    if (!revoked) return json({ error: "no such complimentary key" }, 404);
    await auditQuietly(openStore(), { actor, action: "estate_key_revoke", name: id, ip, outcome: "ok", detail: null });
    return json({ ok: true, revoked: id });
  } catch {
    return json({ error: "could not revoke the key" }, 500);
  }
}
