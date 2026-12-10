/**
 * GitHub App webhook endpoint — dual-host ingress (Phase 1).
 *
 * GateTest is dual-host as of 2026-04-22: push / PR events can arrive
 * from Gluecron (via the Signal Bus at /api/events/push) OR from a
 * GitHub App webhook (this path). Both paths enqueue into the shared
 * `scan_queue` — downstream scan execution is host-agnostic because
 * `gluecron-client.ts` falls back to the GitHub REST API when a GitHub
 * PAT is configured.
 *
 * This replaces the 410 Gone placeholder that was in place during the
 * Gluecron-only migration (Known Issue #8, 2026-04-19 → 2026-04-22).
 * The Bible's strategic direction remains Gluecron-first long-term, but
 * GitHub is the distribution channel NOW — turning it off before
 * Gluecron has paying customers was a commercial misstep.
 *
 * Phase 2 (shipped 2026-04-23): commit-status + PR comment are posted
 * back to GitHub after the scan completes. The `scan_queue.host` column
 * tags each job ('github' here, 'gluecron' via /api/events/push) and the
 * worker's dispatchCallback() branches on job.host — GitHub-host jobs go
 * through website/app/lib/github-callback.js (commit status + formatted
 * PR comment), Gluecron-host jobs through the Gluecron callback.
 *
 * Wire contract: see website/app/lib/github-events.js for the full
 * contract, HMAC format, and event-handling rules. Unit tests live at
 * tests/github-events.test.js.
 */

import { NextRequest, NextResponse } from "next/server";
import { siteUrl } from "@/app/lib/site-url";
import { getDb } from "@/app/lib/db";

// CommonJS interop — helpers are .js using require-style exports.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const githubEvents = require("@/app/lib/github-events");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const queueStore = require("@/app/lib/scan-queue-store");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const installScan = require("../../../../src/core/scan-queue-install");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { verifyGitHubSignature } = require("@/app/lib/github-signature");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const githubApp = require("@/app/lib/github-app");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { postCommitStatus } = require("@/app/lib/github-callback");

export async function POST(req: NextRequest) {
  let rawBody: string;
  try {
    rawBody = await req.text();
  } catch {
    return NextResponse.json({ error: "malformed: cannot read body" }, { status: 400 });
  }

  const eventType = req.headers.get("x-github-event");
  const delivery = req.headers.get("x-github-delivery");
  const signatureHeader = req.headers.get("x-hub-signature-256");

  let sql;
  try {
    sql = getDb();
  } catch (err) {
    console.error("[GateTest] WEBHOOK_DB_UNAVAILABLE:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "database_unavailable", code: "WEBHOOK_DB_UNAVAILABLE" }, { status: 503 });
  }

  // The platform's own origin from the one definition (site-url.js), never the request's Host header.
  const baseUrl = siteUrl();

  let result: { status: number; body: unknown };
  try {
    const event = {
      rawBody,
      eventType,
      delivery,
      signatureHeader,
      env: process.env,
      sql,
      queueStore,
      fetchImpl: typeof fetch === "function" ? fetch : undefined,
      baseUrl,
    };
    // GT-C.31: installation.created / installation_repositories.added enqueue the first quick scan at top priority.
    // Any other event type returns null here and takes the ordinary path.
    const installResult = await installScan.processInstallEvent({ ...event, githubApp, postCommitStatus, verifyGitHubSignature });
    if (installResult) result = installResult;
    else result = await githubEvents.processGitHubEvent(event);
  } catch (err) { // error-ok — webhook handler must never crash the Vercel function
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[GateTest] GitHub webhook processing error:", msg);
    return NextResponse.json({ error: "Internal webhook error" }, { status: 500 });
  }

  // A bad signature (401), missing secret (503), full queue (429) or
  // malformed payload (400) must be VISIBLE in GitHub's delivery log — a
  // blanket 200 "processing" hid every one of them and disabled redelivery
  // (2026-08-18 audit; /api/events/push already did this correctly).
  if (result.status === 204) return new NextResponse(null, { status: 204 });
  return NextResponse.json(result.body ?? { status: "processing" }, { status: result.status });
}



// GET health shim — lets ops dashboards confirm the webhook is live.
export async function GET() {
  return NextResponse.json({
    status: "ok",
    app: "GateTest",
    mode: "dual-host",
    hosts: ["github", "gluecron"],
    events: "/api/webhook (github) | /api/events/push (gluecron)",
  });
}
