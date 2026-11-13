/**
 * GET /api/control/stream: server-sent events from the control_events outbox.
 *
 * Bounded at 55 s; the client reconnects with Last-Event-ID (or ?cursor=) and
 * receives only newer events. No module-level state: the cursor lives in one
 * connection's closure (ADR-008 section 2.1).
 */

import { NextRequest } from "next/server";
import { requireActor } from "@/app/lib/control/authz";
import { parseCursor, sseStream } from "@/app/lib/control/events";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const auth = await requireActor(req, { role: "viewer", mutating: false, touch: false });
  if (!auth.ok) return auth.response;
  const cursor = parseCursor(req.headers.get("last-event-id"), req.nextUrl.searchParams.get("cursor"));
  return new Response(sseStream(auth.sql, cursor), {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
    },
  });
}
