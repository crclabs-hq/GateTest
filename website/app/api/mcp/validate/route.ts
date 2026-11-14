/**
 * MCP API Key Validation — POST /api/mcp/validate   body: { "key": "gtmcp_xxx" }
 *
 * Used by the MCP server process (bin/gatetest-mcp.mjs) to verify that
 * a GATETEST_API_KEY belongs to an active $29/mo MCP subscription.
 *
 * Why POST (2026-11-14): the key used to travel in the query string
 * (GET ?key=...), which lands in access logs, proxy logs and history. A
 * request body is not logged. The key never appears in a URL, a log line or a
 * response from this route.
 *
 * DEPRECATED: GET /api/mcp/validate?key=gtmcp_xxx. Kept answering exactly as
 * before (same bodies) because @gatetest/mcp-server 1.3.0 and @gatetest/cli
 * 1.63.0 are published on npm and still call it; every GET response carries
 * `Deprecation: true`. Remove it once those releases are no longer in use.
 *
 * Design:
 * - No auth and no cookies: the key itself is the secret, and this is a
 *   machine call from a CLI, so there is no session for CSRF to protect (the
 *   Origin check in this app guards cookie-authenticated writes, e.g. the
 *   admin guard's `mutating: true`).
 * - Returns 200 with { valid: boolean } for every key or body, good or bad,
 *   so network errors are distinguishable from "invalid key". The one
 *   exception is the rate limiter: 429 (or 503 never, the limiter fails open)
 *   with Retry-After and no `valid` field.
 * - Single indexed DB query (<5ms on Neon). MCP server caches result for
 *   1 hour so this is called at most once per hour per running process.
 */

import { NextRequest, NextResponse } from "next/server";
import { dbLimiter } from "@/app/lib/db-rate-limit";

// Unauthenticated endpoint that answers valid/invalid for a secret, so it is
// rate limited per client address on BOTH methods, in the shared database
// (never per process). publicApi is 30/min: an honest MCP server validates once
// per start and caches the answer for an hour, so it never gets near it.
// failMode "open": a limiter-store outage falls back to per-instance counts and
// is logged, so paying MCP users are not locked out by a database blip, and
// guessing stays bounded (per instance) and impractical anyway (64 hex chars
// of key). Over the limit the answer is 429 + Retry-After with NO valid field:
// clients treat a non-ok response as "could not check", not as "invalid".
const _limiter = dbLimiter({ namespace: "mcp-validate", preset: "publicApi", failMode: "open" });

async function limited(req: NextRequest): Promise<NextResponse | null> {
  const rl = await _limiter.guard(req);
  if (rl.allowed) return null;
  return NextResponse.json(rl.body, { status: rl.status ?? 429, headers: rl.headers as Record<string, string> });
}

// A real key is 70 chars; anything near this size is not a key. Bounds what a
// body can make us read.
const MAX_BODY_BYTES = 1024;

async function validateApiKey(key: string): Promise<boolean> {
  // Fast reject — all valid keys start with gtmcp_ and are 70 chars total.
  if (!key.startsWith("gtmcp_") || key.length < 70) return false;

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { findByApiKey } = require("@/app/lib/mcp-subscription-store");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getDb } = require("@/app/lib/db");

    const row = await findByApiKey(getDb(), key);
    return row?.status === "active";
  } catch (err) {
    // DB unreachable — fail-safe: return invalid rather than 500 so the MCP
    // server falls back gracefully (stale cache or false rather than crashing).
    // The message is scrubbed of the key in case a driver echoes parameters.
    const msg = err instanceof Error ? err.message : "unknown";
    console.error("[mcp/validate] DB error:", msg.split(key).join("[redacted]"));
    return false;
  }
}

export async function POST(req: NextRequest) {
  const refused = await limited(req);
  if (refused) return refused;
  let key = "";
  try {
    // A CLI client (fetch with a string body) always sends Content-Length. A
    // missing or over-cap length is refused without reading a byte, so a
    // chunked body cannot make us buffer more than the cap.
    const declared = Number(req.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > 0 && declared <= MAX_BODY_BYTES) {
      const text = await req.text();
      if (text.length <= MAX_BODY_BYTES) {
        const body = JSON.parse(text) as { key?: unknown };
        if (body && typeof body.key === "string") key = body.key;
      }
    }
  } catch {
    // Missing or malformed JSON: same answer as a bad key, never a 500.
    key = "";
  }
  // The credential is checked and a failed check is answered as invalid: the
  // success answer is only reachable through the validation.
  if (!(await validateApiKey(key))) return NextResponse.json({ valid: false });
  return NextResponse.json({ valid: true });
}

/** @deprecated The key travels in the URL. Use POST with a JSON body. */
export async function GET(req: NextRequest) {
  const refused = await limited(req);
  if (refused) return refused;
  const key = new URL(req.url).searchParams.get("key") ?? "";
  const headers = { Deprecation: "true" };
  if (!(await validateApiKey(key))) return NextResponse.json({ valid: false }, { headers });
  return NextResponse.json({ valid: true }, { headers });
}
