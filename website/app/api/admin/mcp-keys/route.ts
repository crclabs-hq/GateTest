/**
 * Admin hosted-MCP keys: the lost-key path. Only a key's hash is stored (migration 0011), so a key
 * can no longer be shown or re-sent; it can be replaced.
 *
 * GET  /api/admin/mcp-keys   subscriptions, masked (prefix only, status, e-mail, delivered?)
 * POST /api/admin/mcp-keys   body { subscriptionId }: issue a new key, invalidate the old one in the
 *                            same statement, e-mail the new key to the subscription's own address.
 *                            The key is not in the response when the e-mail was accepted; when the
 *                            mail provider refused it, the response carries it once (502) so support
 *                            can deliver it by hand.
 *
 * Admin session + same-origin + step-up on the write. Each rotation is written to the hash-chained
 * admin audit trail (the key value never).
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { getDb } from "@/app/lib/db";
import { actorOfAsync, auditQuietly, openStore } from "@/app/lib/secrets/http";
const store = require("@/app/lib/mcp-subscription-store");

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
    return json({ subscriptions: await store.listMcpSubscriptions(sql) });
  } catch {
    return json({ error: "could not read MCP subscriptions" }, 500);
  }
}

export async function POST(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true, fresh: true });
  if (refused) return refused;
  let body: { subscriptionId?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }
  const subscriptionId = typeof body.subscriptionId === "string" ? body.subscriptionId.trim() : "";
  if (!subscriptionId) return json({ error: "subscriptionId is required" }, 400);
  const sql = database();
  if (!sql) return json({ error: "database not configured" }, 503);
  const { actor, ip } = await actorOfAsync(req);
  let rotated;
  try {
    rotated = await store.rotateMcpKey(sql, subscriptionId);
  } catch {
    return json({ error: "could not rotate the key" }, 500);
  }
  if (!rotated) return json({ error: "no such subscription" }, 404);
  await auditQuietly(openStore(), { actor, action: "mcp_key_rotate", name: subscriptionId, ip, outcome: "ok", detail: rotated.keyHint });
  if (rotated.status !== "active") {
    // A key for a subscription that is not active would not verify: nothing to deliver.
    return json({ ok: true, rotated: true, delivered: false, note: `subscription is ${rotated.status}; the old key no longer works and the new one stays unusable until it is active` });
  }
  if (!rotated.customerEmail) {
    return json({ ok: true, rotated: true, delivered: false, plaintext_key: rotated.apiKey, warning: "No e-mail on the subscription. Deliver this key by hand; it will not be shown again." }, 200);
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { sendApiKeyEmail } = require("@/app/lib/digest-mailer");
  const sent: { ok: boolean } = await sendApiKeyEmail({ to: rotated.customerEmail, apiKey: rotated.apiKey });
  if (!sent || !sent.ok) {
    return json({ ok: false, rotated: true, delivered: false, plaintext_key: rotated.apiKey, warning: "The e-mail was not accepted. Deliver this key by hand; it will not be shown again." }, 502);
  }
  try {
    await store.markKeyEmailed(sql, subscriptionId);
  } catch {
    // Delivered; only the bookkeeping failed. The key still works.
  }
  return json({ ok: true, rotated: true, delivered: true, keyHint: rotated.keyHint });
}
