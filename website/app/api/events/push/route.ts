/**
 * Signal Bus E1 — inbound push-event receiver.
 *
 * Wire contract (GateTest's OWN copy — do NOT import from Gluecron,
 * HTTP-only coupling rule):
 *
 *   POST /api/events/push
 *   Headers (one secret, either form):
 *     X-Signal-Signature: sha256=<hmac(MERJAX_EMITTER_SECRET, rawBody)>
 *     Authorization: Bearer <MERJAX_EMITTER_SECRET>
 *     Content-Type: application/json
 *   Body — Signal Bus shape, OR Gluecron gate.ts's legacy
 *     { repository, ref, sha, baseSha?, source:"gluecron", mode } which is
 *     normalised with a deterministic eventId (events-push.js):
 *     {
 *       eventId: "<uuid-v4>",              // idempotency key
 *       eventType: "push.received",
 *       repository: "owner/name",
 *       sha: "<40-hex>",
 *       ref: "refs/heads/main",
 *       pullRequestNumber: <int|null>,
 *       baseSha: "<40-hex>",               // optional — the pre-push tip; on a NEW branch the merge-base
 *                                          // with the default branch (Merjax PR 8700, live 2026-11-15);
 *                                          // OMITTED only with no common ancestor, the default branch's
 *                                          // own first push, a tag, or a failed lookup; never all-zero
 *       emittedAt: "<ISO-8601>"
 *     }
 *
 *   Responses:
 *     202 { queued: true, eventId }
 *     200 { duplicate: true, eventId }
 *         A repeat of an event id we hold, from the same repository, also carries state:
 *         { duplicate, eventId, state: "done", verdict: <the callback body for that row> },
 *         or state "queued" | "running" | "failed" | "not_checked" with no verdict. A different
 *         repository, or a read error, gets the plain answer.
 *         Contract: docs/contracts/events-push-duplicate.v1.json
 *     429 queue full, Retry-After: 30
 *     401 invalid signature
 *     400 malformed
 *     503 MERJAX_EMITTER_SECRET missing (GLUECRON_EMITTER_SECRET is the alias)
 *
 * Design rationale (Signal Bus E1):
 *   - Gluecron POSTs here on every push; we enqueue immediately and 202
 *     back so Gluecron can keep moving. No blocking scan work inline.
 *   - Idempotency is handled at the DB level — INSERT ... ON CONFLICT
 *     (event_id) DO NOTHING. A retried POST with the same eventId is a
 *     no-op, and we return 200 { duplicate: true }.
 *   - v1 ships inline-kick + Vercel cron together: we fire a best-effort
 *     POST to /api/scan/worker/tick so a push during a cron gap runs
 *     promptly. The 1-minute cron is the fallback; the inline kick is
 *     the optimisation. Kick failure is logged and discarded.
 *   - Serverless rule compliance: no in-memory state, every handler
 *     is stateless, all persistence goes through scan-queue-store.
 *
 * The validator's rules are published as a generated contract:
 * docs/contracts/events-push-validator.v1.json (scripts/generate-events-push-contract.js).
 *
 * See website/app/lib/events-push.js for the pure helpers that back
 * this route; tests live at tests/events-push.test.js.
 */

import { NextRequest, NextResponse } from "next/server";
import { siteUrl } from "@/app/lib/site-url";
import { getDb } from "@/app/lib/db";

// CommonJS interop — the helpers are .js and our lib/* use require-style.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const eventsPush = require("@/app/lib/events-push");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const queueStore = require("@/app/lib/scan-queue-store");

/**
 * One line per auth refusal, so a host's 401 is visible in our journal. Identifiers only: never the
 * Authorization header, the signature, the secret or the raw body. The reason is the route's own view
 * (events-push.js answers 401 for any bad credential), so it is "auth".
 */
function logRefusal(status: number, rawBody: string) {
  let eventId = "-";
  let repo = "-";
  try {
    const b = JSON.parse(rawBody);
    const clean = (v: unknown, n: number) => (typeof v === "string" && v ? v.replace(/[^\x21-\x7e]/g, "").slice(0, n) || "-" : "-");
    eventId = clean(b && b.eventId, 8);
    repo = clean(b && b.repository, 100);
  } catch {
    // unparseable body: the dashes say so
  }
  console.warn(`[events-push] refused status=${status} reason=auth eventId=${eventId} repo=${repo}`);
}

export async function POST(req: NextRequest) {
  let rawBody: string;
  try {
    rawBody = await req.text();
  } catch {
    return NextResponse.json({ error: "malformed: cannot read body" }, { status: 400 });
  }

  const signatureHeader = req.headers.get("x-signal-signature");
  const authorizationHeader = req.headers.get("authorization");

  let sql;
  try {
    sql = getDb();
  } catch (err) {
    // The database error text can carry a connection string; the sender gets a fixed code.
    console.error("[api/events/push] EVENTS_PUSH_DB_UNAVAILABLE:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "database_unavailable", code: "EVENTS_PUSH_DB_UNAVAILABLE" }, { status: 503 });
  }

  // The platform's own origin from the one definition (site-url.js), never the request's Host header.
  const baseUrl = siteUrl();

  // processPushEvent verifies the signature first, then touches the queue. A store or queue throw
  // used to leave the framework's bare 500 and no log line on the route every push scan enters by.
  let result;
  try {
    result = await eventsPush.processPushEvent({
      rawBody,
      signatureHeader,
      authorizationHeader,
      env: process.env,
      sql,
      queueStore,
      fetchImpl: (url: string, init: RequestInit) => fetch(url, init),
      baseUrl,
    });
  } catch (err) {
    console.error("[api/events/push] EVENTS_PUSH_PROCESSING_FAILED:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "processing_failed", code: "EVENTS_PUSH_PROCESSING_FAILED" }, { status: 500 });
  }

  if (result.status === 401 || result.status === 403) logRefusal(result.status, rawBody);

  const res = NextResponse.json(result.body, { status: result.status });
  if (result.headers) {
    for (const [k, v] of Object.entries(result.headers)) {
      res.headers.set(k, v as string);
    }
  }
  return res;
}
