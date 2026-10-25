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
 *   - reads the client IP with the one helper (lib/rate-limit extractClientIp);
 *   - hands both to the handler with the DB and the mail transport;
 *   - answers in the event-stream shape the widget already reads
 *     (`event: token` with the text, then `event: meta`, then `event: done`).
 *
 * Request:  { message: string, conversationId?: string, contactEmail?: string }
 *           (the old widget's { messages: [...] } is still accepted: its last
 *           user turn is the message; its other turns are ignored — history
 *           comes from the server's store only)
 * Response: text/event-stream, or JSON { error } with 400 / 413 / 429 / 503.
 *
 * Rate limit: durable (Postgres, lib/support/store.js takeMessageSlot) —
 * the per-process limiter this route used to have is gone.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { CUSTOMER_COOKIE_NAME, verifyCustomerSession } from "@/app/lib/customer-session";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handleSupportMessage } = require("@/app/lib/support/chat-handler") as {
  handleSupportMessage: (req: {
    body: unknown; session: { email: string } | null; ip: string; env: Record<string, string | undefined>;
    sql: unknown; deliver: unknown;
  }) => Promise<{ status: number; body: Record<string, unknown> }>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { extractClientIp } = require("@lib/rate-limit") as { extractClientIp: (req: NextRequest) => string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { deliver } = require("@/app/lib/mail-transport") as { deliver: unknown };

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

function sessionOf(req: NextRequest): { email: string } | null {
  const secret = process.env.SESSION_SECRET || "";
  if (!secret) return null;
  const payload = verifyCustomerSession(req.cookies.get(CUSTOMER_COOKIE_NAME)?.value, secret);
  return payload && typeof payload.e === "string" && payload.e.includes("@") ? { email: payload.e } : null;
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

export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "Support chat is not configured on this deployment." }, { status: 503 });
  }
  try {
    const result = await handleSupportMessage({
      body,
      session: sessionOf(req),
      ip: extractClientIp(req),
      env: process.env,
      sql: getDb(),
      deliver,
    });
    if (result.status !== 200) return NextResponse.json(result.body, { status: result.status });
    return new Response(eventStream(result.body), { status: 200, headers: sseHeaders() });
  } catch (err) {
    console.warn("[api/chat] support turn failed:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "The support agent could not answer just now. Please try again in a moment." }, { status: 500 });
  }
}

export async function GET() {
  return NextResponse.json(
    { hint: "POST { message, conversationId? } to ask the GateTest support agent." },
    { status: 405 },
  );
}
