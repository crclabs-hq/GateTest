/**
 * POST /api/notify — "email me when it launches" signup.
 *
 * Body: { email: string, topic: string }  (VALID_TOPICS in lib/notify-store.js)
 *
 *   200 { ok: true }                      — recorded (idempotent on repeat)
 *   400 { ok: false, error }              — invalid email or unknown topic
 *   429                                    — rate limited (5/min per IP)
 *   503 { ok: false, error }              — persistence unavailable
 *
 * Consumer: /connect/gluecron (onboarding PR 9, topic "gluecron"). Emails
 * land in notify_signups; DELETE /api/admin/notify removes one (the "reply
 * to remove" promise under the form).
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { csrfOk } from "@/app/lib/password-auth-http";
import { getDb } from "@/app/lib/db";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { addSignup, isValidEmail, VALID_TOPICS } = require("@/app/lib/notify-store") as {
  addSignup: (
    sql: unknown,
    opts: { email: string; topic: string }
  ) => Promise<{ ok: boolean; alreadySignedUp: boolean }>;
  isValidEmail: (email: unknown) => boolean;
  VALID_TOPICS: Set<string>;
};
import { dbLimiter } from "@/app/lib/db-rate-limit";

const _notifyLimiter = dbLimiter({ namespace: "notify", preset: "notify", failMode: "open" });

export const runtime = "nodejs";

const MAX_BODY_BYTES = 16 * 1024;

// auth-public — "email me when it launches" signup, rendered by the public
// components/NotifySignup.tsx. Requiring an account to ask for an announcement
// is the funnel it exists to open.
export async function POST(req: NextRequest) {
  const _rl = await _notifyLimiter.guard(req);
  if (!_rl.allowed) {
    return NextResponse.json(_rl.body ?? { ok: false, error: "rate limited" }, {
      status: _rl.status ?? 429,
      headers: _rl.headers as Record<string, string>,
    });
  }

  // A public form that stores an address: only this site's pages may drive it.
  if (!csrfOk(req)) return NextResponse.json({ error: "cross_origin" }, { status: 403, headers: { "cache-control": "no-store" } });

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { ok: false, error: read.status === 413 ? "Request body too large" : "invalid JSON body" },
      { status: read.status },
    );
  }
  const body = read.body as { email?: unknown; topic?: unknown };

  const email = typeof body.email === "string" ? body.email.trim() : "";
  const topic = typeof body.topic === "string" ? body.topic : "";

  if (!isValidEmail(email)) {
    return NextResponse.json({ ok: false, error: "valid email required" }, { status: 400 });
  }
  if (!VALID_TOPICS.has(topic)) {
    return NextResponse.json({ ok: false, error: "unknown topic" }, { status: 400 });
  }

  try {
    const sql = getDb();
    await addSignup(sql, { email, topic });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[notify] signup failed:", err instanceof Error ? err.message : err);
    return NextResponse.json(
      { ok: false, error: "could not save signup — please try again" },
      { status: 503 }
    );
  }
}
