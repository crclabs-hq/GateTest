/**
 * /api/releases/notify — internal trigger for the release-notes e-mail.
 *
 * POST /api/releases/notify   body: { version: string }
 *   Auth: Bearer GATETEST_INTERNAL_TOKEN (same check as /api/fixes — this is
 *   an internal-only route, never called from the browser).
 *
 * Called by .github/workflows/publish.yml after a successful npm publish,
 * ONLY when the repo variable GATETEST_RELEASE_NOTIFY_ENABLED == '1'
 * (Bible Boss Rule: sending mail to customers is user communication and
 * ships OFF by default). When the flag is off this route itself also
 * refuses — belt and braces, since the flag is read from the server's own
 * env, not trusted from the caller.
 *
 * Returns the three-state result from notifyRelease() unchanged; the flag
 * being off is surfaced as HTTP 503 with reason: "disabled" so the caller
 * (and anyone curling it by hand) can tell "off on purpose" from "broken".
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { getDb } from "@/app/lib/db";
import { safeEqual } from "@/app/lib/github-signature";

const {
  releaseNotifyEnabled,
  notifyRelease,
} = require("@/app/lib/release-notifier");

// Same fallback as /api/fixes — falls back to GATETEST_ADMIN_PASSWORD so
// existing infra doesn't need a new secret.
const INTERNAL_TOKEN = process.env.GATETEST_INTERNAL_TOKEN || process.env.GATETEST_ADMIN_PASSWORD || "";
const MAX_BODY_BYTES = 16 * 1024;

export async function POST(req: NextRequest) {
  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!INTERNAL_TOKEN || !safeEqual(token, INTERNAL_TOKEN)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!releaseNotifyEnabled()) {
    return NextResponse.json(
      { status: "disabled", sent: 0, skipped: 0, reason: "GATETEST_RELEASE_NOTIFY_ENABLED is not \"1\"" },
      { status: 503 }
    );
  }

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { error: read.status === 413 ? "Request body too large" : "invalid JSON body" },
      { status: read.status },
    );
  }
  const body = read.body as { version?: string };

  const version = typeof body.version === "string" ? body.version.trim() : "";
  if (!version) {
    return NextResponse.json({ error: "version is required" }, { status: 400 });
  }

  try {
    const sql = getDb();
    const result = await notifyRelease({ sql, version });
    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "database not configured" },
      { status: 503 }
    );
  }
}
