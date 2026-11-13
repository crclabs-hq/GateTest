/**
 * DELETE /api/admin/notify — remove one notify-me signup.
 *
 * Why it exists: the /connect/gluecron form says "Stored only to send this
 * one email; reply to remove." Until 2026-10-15 lib/notify-store.js could
 * only add and list rows, so that promise had no way to be kept
 * (docs/onboarding-audit/05-synthesis.md §7 PR 9: the removal path ships
 * BEFORE topic `gluecron` starts collecting). The owner honours a reply by
 * calling this route with the address that wrote in.
 *
 * Who may call it: the admin only — requireAdminRouteAsync (app/lib/admin-guard.ts),
 * same-origin on this write. A visitor cannot remove someone else's address
 * because nothing here trusts the caller's claim to own an email.
 *
 * Body: { email: string, topic: string }  (topic from VALID_TOPICS)
 *
 *   200 { ok: true, removed: true }                   — the row is gone
 *   404 { ok: false, removed: false, error }          — no row matched (nothing was removed)
 *   400 { ok: false, error }                          — invalid JSON, email or topic
 *   401 / 403                                         — not the admin / cross-origin write
 *   503 { ok: false, error }                          — persistence unavailable
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { getDb } from "@/app/lib/db";
const { removeSignup, isValidEmail, VALID_TOPICS } = require("@/app/lib/notify-store") as {
  removeSignup: (
    sql: unknown,
    opts: { email: string; topic: string }
  ) => Promise<{ ok: boolean; removed: boolean }>;
  isValidEmail: (email: unknown) => boolean;
  VALID_TOPICS: Set<string>;
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store" } as const;

function reply(body: Record<string, unknown>, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

export async function DELETE(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true, fresh: true });
  if (refused) return refused;

  let body: { email?: unknown; topic?: unknown };
  try {
    body = await req.json();
  } catch {
    return reply({ ok: false, error: "invalid JSON body" }, 400);
  }
  const email = typeof body?.email === "string" ? body.email.trim() : "";
  const topic = typeof body?.topic === "string" ? body.topic : "";
  if (!isValidEmail(email)) return reply({ ok: false, error: "valid email required" }, 400);
  if (!VALID_TOPICS.has(topic)) return reply({ ok: false, error: "unknown topic" }, 400);

  if (!process.env.DATABASE_URL) {
    return reply({ ok: false, error: "persistence unavailable (DATABASE_URL unset)" }, 503);
  }
  try {
    const { removed } = await removeSignup(getDb(), { email, topic });
    return removed
      ? reply({ ok: true, removed: true }, 200)
      : reply({ ok: false, removed: false, error: "no signup for that email and topic" }, 404);
  } catch (err) {
    // The message names the failing query, never the address.
    console.error("[admin/notify] removal failed:", err instanceof Error ? err.message : String(err));
    return reply({ ok: false, error: "could not remove the signup, try again" }, 503);
  }
}
