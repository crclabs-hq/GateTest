/**
 * Licence verification: POST /api/v1/license/verify
 *
 *   Authorization: Bearer <gtns_ or gtmcp_ key>
 *
 *   200 { ok: true, entitlements: ["no-slop"], org: "github.com/acme", expiresAt: null }   (gtns_ key)
 *   200 { ok: true, entitlements: [], org: null, expiresAt: null }                          (gtmcp_ key: valid, no No-Slop)
 *   401 { ok: false }  unknown, malformed, canceled or past-due key
 *   429 per-IP or per-key rate limit | 503 the store could not be read (not checked)
 *
 * The engine (src/core/licensed-modules.js) calls this once per run when
 * GATETEST_API_KEY is set. The key is never echoed in any response. Rate
 * limits are counted in the shared database (no per-process state).
 */

import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { dbLimiter } from "@/app/lib/db-rate-limit";
import { getDb } from "@/app/lib/db";
import { authenticateLicenseKey, bearerKey, keyFamily } from "@/app/lib/license-verify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store", "X-GateTest-API-Version": "v1" };

const _ipLimiter = dbLimiter({ namespace: "license-verify-ip", preset: "publicApi", failMode: "open" });
// One CI run verifies once; 120 a minute per key is far above any real pipeline.
const _keyLimiter = dbLimiter({ namespace: "license-verify-key", preset: { windowMs: 60_000, maxRequests: 120 }, failMode: "open" });

function answer(status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

export async function POST(req: NextRequest) {
  const ip = await _ipLimiter.guard(req);
  if (!ip.allowed) return answer(ip.status ?? 429, { ok: false, ...(ip.body ?? {}) }, (ip.headers ?? {}) as Record<string, string>);

  const key = bearerKey(req.headers.get("authorization") ?? "");
  if (!keyFamily(key)) return answer(401, { ok: false, error: "invalid or revoked key" });

  // Counted by a digest of the key, so the limiter's rows hold no key material.
  const bucket = crypto.createHash("sha256").update(key).digest("hex").slice(0, 32);
  const perKey = await _keyLimiter.limiter.check(bucket);
  if (!perKey.allowed) {
    const retry = String(Math.max(1, Math.ceil(perKey.resetMs / 1000)));
    return answer(perKey.failedClosed ? 503 : 429, { ok: false, error: "Too many requests", retryAfter: Number(retry) }, { "Retry-After": retry });
  }

  let sql;
  try {
    sql = getDb();
  } catch {
    return answer(503, { ok: false, error: "verification unavailable: not checked" });
  }
  const out = await authenticateLicenseKey(sql, key);
  return answer(out.status, out.body);
}
