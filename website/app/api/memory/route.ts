/**
 * Customer Memory API — GET / POST / DELETE in one route.
 *
 *   GET    /api/memory?scope=<scope>&key=<key>   — fetch one value
 *   GET    /api/memory?scope=<scope>             — list keys in a scope
 *   POST   /api/memory                            — set { scope, key, value }
 *   DELETE /api/memory?scope=<scope>&key=<key>   — delete one value
 *
 * Auth: Authorization: Bearer gt_live_... (Scan+Fix or Nuclear tier only).
 *
 * Why one route file: Memory is a thin CRUD surface; the auth + tier guard
 * are identical for every verb so co-locating them keeps the policy in one
 * place. (See AGENTS.md — Next 16 App Router supports multiple HTTP-verb
 * exports from one route.ts.)
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonObject } from "@/app/lib/json-body";
import { authenticateApiKey, checkRateLimit, recordApiCall } from "@/app/lib/api-key";
import {
  ensureMemoryTable,
  tierAllowed,
  validateScope,
  validateKey,
  validateValue,
  setValue,
  getValue,
  listKeys,
  deleteValue,
} from "@/app/lib/customer-memory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 503 not_checked when the schema ledger is behind (GT-F.162); any other error rethrows as before. */
async function schemaGate(): Promise<NextResponse | null> {
  try {
    await ensureMemoryTable();
    return null;
  } catch (err) {
    const e = err as { code?: string; reason?: string };
    if (e && e.code === "schema_not_checked") {
      return NextResponse.json(
        { state: "not_checked", reason: String(e.reason ?? "schema not checked") },
        { status: 503 }
      );
    }
    throw err;
  }
}

/**
 * Book the call with the status the caller actually receives (it was booked as 200 before the work
 * ran, so a failure counted as a success), then hand the response back.
 */
function booked(keyId: string, res: NextResponse): NextResponse {
  // gatetest-fire-and-forget — usage telemetry must never block the API response
  void recordApiCall({ apiKeyId: keyId, statusCode: res.status }).catch((err: unknown) => {
    console.error("[api/memory] recordApiCall failed:", err instanceof Error ? err.message : String(err));
  });
  return res;
}

/** A store failure answers a fixed 500 and is logged; the error text never reaches the caller. */
function storeFailed(keyId: string, err: unknown): NextResponse {
  console.error("[api/memory] MEMORY_STORE_FAILED:", err instanceof Error ? err.message : String(err));
  return booked(keyId, NextResponse.json({ error: "memory_store_failed", code: "MEMORY_STORE_FAILED" }, { status: 500 }));
}

async function authorise(req: NextRequest) {
  const auth = await authenticateApiKey(req);
  if (!auth.ok) return { fail: NextResponse.json({ error: auth.error }, { status: auth.status }) };
  if (!tierAllowed(auth.key.tier_allowed)) {
    return {
      fail: NextResponse.json(
        { error: "Memory requires the Scan+Fix or Forensic tier" },
        { status: 403 }
      ),
    };
  }
  const rl = await checkRateLimit(auth.key);
  if (rl) return { fail: NextResponse.json({ error: rl.error }, { status: rl.status }) };
  if (!auth.key.customer_email) {
    return { fail: NextResponse.json({ error: "API key has no customer identity" }, { status: 403 }) };
  }
  return { auth };
}

export async function GET(req: NextRequest) {
  const a = await authorise(req);
  if ("fail" in a) return a.fail;
  const keyId = a.auth.key.id;
  const { searchParams } = new URL(req.url);
  const scopeRaw = searchParams.get("scope");
  const keyRaw = searchParams.get("key");

  const scope = validateScope(scopeRaw);
  if (!scope.ok) return NextResponse.json({ error: scope.error }, { status: scope.status });

  try {
    const behind = await schemaGate();
    if (behind) return booked(keyId, behind);

    if (keyRaw === null) {
      const limitParam = Number(searchParams.get("limit") || "100");
      const rows = await listKeys(a.auth.key.customer_email!, scope.value, limitParam);
      return booked(keyId, NextResponse.json({ scope: scope.value, items: rows }));
    }
    const key = validateKey(keyRaw);
    if (!key.ok) return NextResponse.json({ error: key.error }, { status: key.status });

    const row = await getValue(a.auth.key.customer_email!, scope.value, key.value);
    if (!row) return booked(keyId, NextResponse.json({ error: "not found" }, { status: 404 }));
    return booked(keyId, NextResponse.json(row));
  } catch (err) {
    return storeFailed(keyId, err);
  }
}

export async function POST(req: NextRequest) {
  const a = await authorise(req);
  if ("fail" in a) return a.fail;
  const keyId = a.auth.key.id;
  const body = await readJsonObject(req);
  if (!body) return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  const scope = validateScope(body.scope);
  if (!scope.ok) return NextResponse.json({ error: scope.error }, { status: scope.status });
  const key = validateKey(body.key);
  if (!key.ok) return NextResponse.json({ error: key.error }, { status: key.status });
  const value = validateValue(body.value);
  if (!value.ok) return NextResponse.json({ error: value.error }, { status: value.status });

  try {
    const behind = await schemaGate();
    if (behind) return booked(keyId, behind);
    await setValue(a.auth.key.customer_email!, scope.value, key.value, value.value);
    return booked(keyId, NextResponse.json({ ok: true, scope: scope.value, key: key.value }));
  } catch (err) {
    return storeFailed(keyId, err);
  }
}

export async function DELETE(req: NextRequest) {
  const a = await authorise(req);
  if ("fail" in a) return a.fail;
  const keyId = a.auth.key.id;
  const { searchParams } = new URL(req.url);
  const scope = validateScope(searchParams.get("scope"));
  if (!scope.ok) return NextResponse.json({ error: scope.error }, { status: scope.status });
  const key = validateKey(searchParams.get("key"));
  if (!key.ok) return NextResponse.json({ error: key.error }, { status: key.status });

  try {
    const behind = await schemaGate();
    if (behind) return booked(keyId, behind);
    const deleted = await deleteValue(a.auth.key.customer_email!, scope.value, key.value);
    if (!deleted) return booked(keyId, NextResponse.json({ error: "not found" }, { status: 404 }));
    return booked(keyId, NextResponse.json({ ok: true }));
  } catch (err) {
    return storeFailed(keyId, err);
  }
}
