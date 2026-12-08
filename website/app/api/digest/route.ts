/**
 * POST /api/digest — trigger weekly digest delivery on-demand.
 *
 * Admin-only (GATETEST_ADMIN_PASSWORD). Used by:
 *   - gatetest-digest.timer (Mondays 08:00 UTC, Authorization: Bearer $CRON_SECRET)
 *   - Admin panel manual trigger (admin password)
 *
 * The full run sends at most one digest per repository per ISO week (digest_sends),
 * so a second fire the same week answers alreadySent and mails nobody.
 *
 * Body (optional JSON):
 *   { repo_url?: string }   — when set, send digest only for that repo
 *                             (useful for debugging / per-customer re-send)
 *
 * Response:
 *   { sent, failed, skipped, results }
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { getDb } from "../../lib/db";
import { publicError } from "@/app/lib/api-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;
const MAX_BODY_BYTES = 16 * 1024;

const ADMIN_PASSWORD = process.env.GATETEST_ADMIN_PASSWORD || "";

const scanWorker = require("@/app/lib/scan-worker") as { isAuthorisedTick: (a: { cronHeader: string | null; isAdmin: boolean; env: NodeJS.ProcessEnv }) => boolean };

function isAuthorized(req: NextRequest): boolean {
  // The box's timer: the same CRON_SECRET bearer every tick uses.
  const auth = req.headers.get("authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (bearer && scanWorker.isAuthorisedTick({ cronHeader: bearer, isAdmin: false, env: process.env })) return true;
  if (!ADMIN_PASSWORD) return false;
  // Support both Bearer token and Basic auth (for curl convenience)
  const authHeader = req.headers.get("authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7) === ADMIN_PASSWORD;
  }
  if (authHeader.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(authHeader.slice(6), "base64").toString();
      return decoded.split(":").slice(1).join(":") === ADMIN_PASSWORD;
    } catch {
      return false;
    }
  }
  return false;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok && read.status === 413) {
    return NextResponse.json({ error: "Request body too large" }, { status: 413 });
  }
  const repoUrl = read.ok && typeof read.body.repo_url === "string" ? read.body.repo_url : null;

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { runWeeklyDigests, sendRepoDigest } = require("@/app/lib/weekly-digest");
  const sql = getDb();

  try {
    if (repoUrl) {
      // Single-repo mode — useful for testing and per-customer re-sends
      const result = await sendRepoDigest({ repoUrl, sql });
      return NextResponse.json({
        sent:    result.email.ok || result.slack.ok ? 1 : 0,
        failed:  result.email.ok || result.slack.ok ? 0 : 1,
        skipped: 0,
        results: [{ repoUrl, ...result }],
      });
    }

    const summary = await runWeeklyDigests(sql);
    return NextResponse.json(summary);
  } catch (err) {
    return NextResponse.json(publicError(err, "server_error", "digest run"), { status: 500 });
  }
}

// Allow GET so the cron workflow can do a quick health-check
export async function GET(req: NextRequest): Promise<NextResponse> {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({ ok: true, note: "POST to trigger digest delivery" });
}
