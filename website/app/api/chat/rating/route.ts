/**
 * POST /api/chat/rating — the customer's satisfaction with a support
 * conversation: { conversationId, rating: "up" | "down" }.
 *
 * The rating lands only on a conversation the requester may continue
 * (lib/support/store.js rateConversation: an owned conversation needs the
 * same verified session; an anonymous one needs its 128-bit id). Read by
 * /admin/support.
 *
 *   204           recorded
 *   400 / 404     bad body / no such conversation for this requester
 *   503           persistence unavailable
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { csrfOk } from "@/app/lib/password-auth-http";
import { getDb } from "@/app/lib/db";
import { CUSTOMER_COOKIE_NAME } from "@/app/lib/customer-session";
import { accountFromToken } from "@/app/lib/verified-account";

const { supportAgentEnabled } = require("@/app/lib/support/chat-handler") as { supportAgentEnabled: (env: Record<string, string | undefined>) => boolean };
const store = require("@/app/lib/support/store") as {
  ensureSupportSchema: (sql: unknown) => Promise<void>;
  ownerKeyFor: (email: string | null) => string | null;
  rateConversation: (sql: unknown, r: { id: string; ownerKey: string | null; rating: string }) => Promise<boolean>;
  RATINGS: readonly string[];
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 16 * 1024;

export async function POST(req: NextRequest) {
  // Privacy gate: with the agent off nothing is stored, so there is nothing to rate.
  if (!supportAgentEnabled(process.env)) return NextResponse.json({ error: "not found" }, { status: 404 });
  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { error: read.status === 413 ? "Request body too large" : "Invalid JSON body" },
      { status: read.status },
    );
  }
  const body = read.body as { conversationId?: unknown; rating?: unknown };
  const id = typeof body.conversationId === "string" ? body.conversationId : "";
  const rating = typeof body.rating === "string" ? body.rating : "";
  if (!id || !store.RATINGS.includes(rating)) {
    return NextResponse.json({ error: "conversationId and rating (up | down) are required" }, { status: 400 });
  }
  if (!process.env.DATABASE_URL) return NextResponse.json({ error: "persistence unavailable" }, { status: 503 });
  const secret = process.env.SESSION_SECRET || "";
  // The cookie names the owner only on a same-origin request; a cross-site one is anonymous.
  const account = secret && csrfOk(req) ? accountFromToken(req.cookies.get(CUSTOMER_COOKIE_NAME)?.value, secret) : null;
  // Only a verified address owns a conversation; anything else rates as anonymous.
  const email = account && account.state === "verified" ? account.email : null;
  try {
    const sql = getDb();
    await store.ensureSupportSchema(sql);
    const ok = await store.rateConversation(sql, { id, ownerKey: store.ownerKeyFor(email), rating });
    if (!ok) return NextResponse.json({ error: "no such conversation" }, { status: 404 });
    return new Response(null, { status: 204 });
  } catch (err) {
    // ADR-003: the support tables belong to the migration runner; a database behind the schema is
    // not checked (503), not an outage of this code (500). Anything else is unchanged.
    if (err && typeof err === "object" && (err as { code?: unknown }).code === "schema_not_checked") {
      return NextResponse.json({ state: "not_checked", error: "the rating could not be recorded: schema not checked" }, { status: 503 });
    }
    console.warn("[api/chat/rating] failed:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "could not record the rating" }, { status: 500 });
  }
}
