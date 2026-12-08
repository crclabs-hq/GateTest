/**
 * POST /api/chat — the on-site support agent (Craig 2026-10-22 decisions;
 * "rebuild" 2026-10-25).
 *
 * Thin by design: everything that decides anything is in
 * lib/support/chat-handler.js (tests/support-store.test.js runs it), and the
 * engine behind it is lib/support/engine.js. This file only:
 *   - reads the verified customer session (cookie → SESSION_SECRET), the
 *     SAME identity /api/dashboard uses; nothing in the body can name an
 *     account;
 *   - reads the client key with the one helper (lib/client-ip clientKey: the
 *     trusted-hop client address, IPv6 folded to its /64);
 *   - hands both to the handler with the DB and the mail transport;
 *   - answers in the event-stream shape the widget already reads
 *     (`event: token` with the text, then `event: meta`, then `event: done`).
 *
 * Privacy gate: unless GATETEST_SUPPORT_AGENT_ENABLED is exactly "1", the
 * answer is stateless (fact sheet only; no database, ticket or model),
 * limited per IP by an in-process limiter (PRESETS.chat).
 *
 * Request:  { message: string, conversationId?: string, contactEmail?: string }
 *           (the old widget's { messages: [...] } is still accepted: its last
 *           user turn is the message; its other turns are ignored — history
 *           comes from the server's store only)
 * Response: text/event-stream, or JSON { error } with 400 / 413 / 429 / 503.
 *
 * Rate limit: agent on, durable (Postgres, lib/support/store.js
 * takeMessageSlot); agent off, in-process per instance, because the gate
 * forbids any chat write (statelessLimiter below).
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { csrfOk } from "@/app/lib/password-auth-http";
import { getDb } from "@/app/lib/db";
import { CUSTOMER_COOKIE_NAME } from "@/app/lib/customer-session";
import { accountFromToken } from "@/app/lib/verified-account";
import { clientKey } from "@lib/client-ip";

const { handleChat, supportAgentEnabled } = require("@/app/lib/support/chat-handler") as {
  handleChat: (req: {
    body: unknown; session: { email: string } | null; clientIp: () => string; env: Record<string, string | undefined>;
    getSql: () => unknown; deliver: unknown; statelessLimiter: { check: (key: string) => Promise<{ allowed: boolean }> };
  }) => Promise<{ status: number; body: Record<string, unknown> }>;
  supportAgentEnabled: (env: Record<string, string | undefined>) => boolean;
};
const { RateLimiter, PRESETS } = require("@lib/rate-limit") as {
  RateLimiter: new (opts: { windowMs: number; maxRequests: number }) => { check: (key: string) => Promise<{ allowed: boolean }> };
  PRESETS: { chat: { windowMs: number; maxRequests: number } };
};
const { deliver } = require("@/app/lib/mail-transport") as { deliver: unknown };

// The flag-off path's per-IP message limit. In-process on purpose: with the
// privacy gate off nothing may be written for chat, so the durable store
// limit cannot be used (lib/support/chat-handler.js handleStatelessMessage).
const statelessLimiter = new RateLimiter(PRESETS.chat);

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_BODY_BYTES = 64 * 1024;

function sessionOf(req: NextRequest): { email: string } | null {
  const secret = process.env.SESSION_SECRET || "";
  // The cookie names the customer only on a same-origin request; a cross-site one is anonymous.
  if (!secret || !csrfOk(req)) return null;
  // An address the provider did not verify is anonymous here: no conversation
  // or account fact is keyed by it, and no ticket replies to it.
  const account = accountFromToken(req.cookies.get(CUSTOMER_COOKIE_NAME)?.value, secret);
  return account.state === "verified" ? { email: account.email } : null;
}

function sseHeaders() {
  return {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  };
}

function eventStream(body: Record<string, unknown>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const { text, ...meta } = body;
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`event: token\ndata: ${JSON.stringify({ text })}\n\n`));
      controller.enqueue(encoder.encode(`event: meta\ndata: ${JSON.stringify(meta)}\n\n`));
      controller.enqueue(encoder.encode(`event: done\ndata: {}\n\n`));
      controller.close();
    },
  });
}

// auth-public — public support chat for visitors who have no account yet. A
// session, when present, only adds that customer's own read-only facts
// (verified cookie, never the body); every request is rate limited per client
// key, and with the agent flag off nothing is stored, mailed or sent to a model.
export async function POST(req: NextRequest) {
  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { error: read.status === 413 ? "Request body too large" : "Invalid JSON body" },
      { status: read.status },
    );
  }
  const body = read.body;
  // The privacy gate (GATETEST_SUPPORT_AGENT_ENABLED) is checked inside
  // handleChat before anything else: flag off, the answer is stateless and
  // the database is never opened, so DATABASE_URL is only needed when on.
  if (supportAgentEnabled(process.env) && !process.env.DATABASE_URL) {
    return NextResponse.json({ error: "Support chat is not configured on this deployment." }, { status: 503 });
  }
  try {
    const result = await handleChat({
      body,
      session: sessionOf(req),
      clientIp: () => clientKey(req),
      env: process.env,
      getSql: () => getDb(),
      deliver,
      statelessLimiter,
    });
    if (result.status !== 200) return NextResponse.json(result.body, { status: result.status });
    return new Response(eventStream(result.body), { status: 200, headers: sseHeaders() });
  } catch (err) {
    // ADR-003: the migration runner owns the support tables; a database behind the schema is not checked.
    if ((err as { code?: string } | null)?.code === "schema_not_checked") {
      return NextResponse.json({ state: "not_checked", error: "Support chat is not available just now. Please try again in a moment." }, { status: 503 });
    }
    console.warn("[api/chat] support turn failed:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "The support agent could not answer just now. Please try again in a moment." }, { status: 500 });
  }
}

/**
 * GET /api/chat — which mode the agent is in, for the widget and the
 * dashboard panel: `{ enabled: false }` means answers come from the
 * published information only and nothing is stored. No secret, no count.
 */
// auth-public — reports only whether the agent flag is on; no secret, no count.
export async function GET() {
  return NextResponse.json(
    { enabled: supportAgentEnabled(process.env), hint: "POST { message, conversationId? } to ask the GateTest support agent." },
    { headers: { "cache-control": "no-store" } },
  );
}
