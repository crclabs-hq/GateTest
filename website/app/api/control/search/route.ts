/**
 * GET /api/control/search?q=  scans, customers, repos, keys and secret NAMES
 * (ADR-015 section 5.5). Viewer role or above; a read, so no side effect.
 * Never returns a secret value, key hash or token. A kind that cannot be read
 * is listed as not_checked; the others still answer. no-store.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireActor } from "@/app/lib/control/authz";
import { limitSession } from "@/app/lib/control/rate";
import { KINDS, MIN_QUERY, normalizeQuery, searchControl } from "@/app/lib/control/read/search";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store" } as const;

export async function GET(req: NextRequest) {
  const auth = await requireActor(req, { role: "viewer", mutating: false });
  if (!auth.ok) return auth.response;
  const limited = await limitSession("search", auth.actor.sessionId);
  if (limited) return limited;
  const q = normalizeQuery(req.nextUrl.searchParams.get("q"));
  if (q.length < MIN_QUERY) {
    return NextResponse.json({ error: "query_too_short", min: MIN_QUERY }, { status: 400, headers: NO_STORE });
  }
  const kinds = await searchControl(auth.sql, q);
  const allDown = KINDS.every((k) => kinds[k].state === "not_checked");
  return NextResponse.json(
    { state: allDown ? "not_checked" : "ok", data: { query: q, kinds } },
    { status: allDown ? 503 : 200, headers: NO_STORE },
  );
}
