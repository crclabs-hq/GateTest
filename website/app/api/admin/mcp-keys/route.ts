/** Admin hosted-MCP keys: list masked subscriptions and rotate lost keys (admin + step-up). */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { getDb } from "@/app/lib/db";
import { actorOfAsync, auditQuietly, openStore } from "@/app/lib/secrets/http";
const { NO_STORE, tryOpenDb } = require("@/app/lib/admin-db-http") as { NO_STORE: Record<string, string>; tryOpenDb: <T>(fn: () => T) => T | null };
const store = require("@/app/lib/mcp-subscription-store");

export const dynamic = "force-dynamic";
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

export async function GET(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req);
  if (refused) return refused;
  const sql = tryOpenDb(getDb);
  if (!sql) return json({ error: "database not configured" }, 503);
  try { return json({ subscriptions: await store.listMcpSubscriptions(sql) }); }
  catch { return json({ error: "could not read MCP subscriptions" }, 500); }
}

export async function POST(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true, fresh: true });
  if (refused) return refused;
  let body: { subscriptionId?: unknown };
  try { body = await req.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }
  const subscriptionId = typeof body.subscriptionId === "string" ? body.subscriptionId.trim() : "";
  if (!subscriptionId) return json({ error: "subscriptionId is required" }, 400);
  const sql = tryOpenDb(getDb);
  if (!sql) return json({ error: "database not configured" }, 503);
  const { actor, ip } = await actorOfAsync(req);
  let rotated;
  try { rotated = await store.rotateMcpKey(sql, subscriptionId); }
  catch { return json({ error: "could not rotate the key" }, 500); }
  if (!rotated) return json({ error: "no such subscription" }, 404);
  await auditQuietly(openStore(), { actor, action: "mcp_key_rotate", name: subscriptionId, ip, outcome: "ok", detail: rotated.keyHint });
  if (rotated.status !== "active") {
    return json({ ok: true, rotated: true, delivered: false, note: `subscription is ${rotated.status}; the old key no longer works and the new one stays unusable until it is active` });
  }
  if (!rotated.customerEmail) {
    return json({ ok: true, rotated: true, delivered: false, plaintext_key: rotated.apiKey, warning: "No e-mail on the subscription. Deliver this key by hand; it will not be shown again." }, 200);
  }
  const { sendApiKeyEmail } = require("@/app/lib/digest-mailer");
  const sent: { ok: boolean } = await sendApiKeyEmail({ to: rotated.customerEmail, apiKey: rotated.apiKey });
  if (!sent || !sent.ok) {
    return json({ ok: false, rotated: true, delivered: false, plaintext_key: rotated.apiKey, warning: "The e-mail was not accepted. Deliver this key by hand; it will not be shown again." }, 502);
  }
  try { await store.markKeyEmailed(sql, subscriptionId); } catch { /* delivered; bookkeeping failure does not invalidate key */ }
  return json({ ok: true, rotated: true, delivered: true, keyHint: rotated.keyHint });
}
