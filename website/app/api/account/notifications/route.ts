/**
 * /api/account/notifications — the customer's "Email me release notes"
 * preference (`customers.release_emails_opt_in`, default FALSE — opt-IN).
 *
 * GET   — current state for the signed-in customer (session cookie).
 * POST  — one of two shapes:
 *   { optIn: boolean }  — signed-in customer toggling their own preference.
 *   { token: string }   — the signed one-click unsubscribe link from a
 *                          release e-mail; no session required. This is the
 *                          "signed token route in the same style" the
 *                          release-notifier lib builds (there was no
 *                          existing digest-unsubscribe mechanism to reuse —
 *                          the weekly digest's own unsubscribeUrl has always
 *                          pointed at this not-yet-built page).
 *
 * Identity for the session path comes from the VERIFIED session cookie,
 * never the request body — same rule as /api/dashboard: an address the
 * provider did not verify is refused (403 email_not_verified).
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { csrfOk } from "@/app/lib/password-auth-http";
import crypto from "crypto";
import { getDb } from "@/app/lib/db";
import { emailNotVerified, sessionAccount } from "@/app/lib/verified-account";

const { ensureSchema, verifyUnsubscribeToken } = require("@/app/lib/release-notifier");
import { publicError } from "@/app/lib/api-error";

export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 16 * 1024;

/** The session's verified address, or the refusal to return as is (401 signed out, 403 not verified). */
async function requireSessionEmail(): Promise<{ email: string } | { refusal: NextResponse }> {
  const account = await sessionAccount();
  if (account.state === "verified") return { email: account.email };
  if (account.state === "unverified") return { refusal: emailNotVerified() };
  return { refusal: NextResponse.json({ error: "Sign in to manage notification settings" }, { status: 401 }) };
}

export async function GET() {
  const who = await requireSessionEmail();
  if ("refusal" in who) return who.refusal;
  const email = who.email;
  try {
    const sql = getDb();
    await ensureSchema(sql);
    const rows = await sql`SELECT release_emails_opt_in FROM customers WHERE LOWER(email) = ${email} LIMIT 1`;
    const optIn = Boolean(rows && rows[0] && rows[0].release_emails_opt_in);
    return NextResponse.json({ email, releaseEmailsOptIn: optIn });
  } catch (err) {
    return NextResponse.json(
      publicError(err, "database_unavailable", "account/notifications"),
      { status: 503 }
    );
  }
}

export async function POST(req: NextRequest) {
  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { error: read.status === 413 ? "Request body too large" : "invalid JSON body" },
      { status: read.status }
    );
  }
  const body = read.body as { optIn?: boolean; token?: string };

  // One-click unsubscribe link — no login required, identity comes from the
  // signed token (mirrors the release-notifier lib's own verify function).
  if (typeof body.token === "string" && body.token) {
    const email = verifyUnsubscribeToken(body.token);
    if (!email) {
      return NextResponse.json({ error: "Invalid or expired unsubscribe link" }, { status: 400 });
    }
    try {
      const sql = getDb();
      await ensureSchema(sql);
      const id = crypto.randomUUID();
      await sql`INSERT INTO customers (id, email, release_emails_opt_in)
        VALUES (${id}, ${email}, FALSE)
        ON CONFLICT (email) DO UPDATE SET release_emails_opt_in = FALSE`;
      return NextResponse.json({ ok: true, email, releaseEmailsOptIn: false });
    } catch (err) {
      return NextResponse.json(
        publicError(err, "database_unavailable", "account/notifications"),
        { status: 503 }
      );
    }
  }

  // Signed-in customer toggling their own preference: the session cookie is the
  // credential here, so the write must come from this site (the token path above
  // is authenticated by its signed token and needs no Origin).
  if (!csrfOk(req)) return NextResponse.json({ error: "cross_origin" }, { status: 403, headers: { "cache-control": "no-store" } });
  const who = await requireSessionEmail();
  if ("refusal" in who) return who.refusal;
  const email = who.email;
  if (typeof body.optIn !== "boolean") {
    return NextResponse.json({ error: "optIn (boolean) is required" }, { status: 400 });
  }
  try {
    const sql = getDb();
    await ensureSchema(sql);
    const id = crypto.randomUUID();
    await sql`INSERT INTO customers (id, email, release_emails_opt_in)
      VALUES (${id}, ${email}, ${body.optIn})
      ON CONFLICT (email) DO UPDATE SET release_emails_opt_in = ${body.optIn}`;
    return NextResponse.json({ ok: true, email, releaseEmailsOptIn: body.optIn });
  } catch (err) {
    return NextResponse.json(
      publicError(err, "database_unavailable", "account/notifications"),
      { status: 503 }
    );
  }
}
