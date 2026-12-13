/**
 * GET /api/control/launch  the stored results of the launch jobs and the launch metrics (ADR-015 A18).
 * Viewer role or above; a read, so it spends nothing and starts nothing: HN polling is handled by
 * community_poll, drafting is community.draft, and the SEO submit is launch.seo-submit. no-store.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireActor } from "@/app/lib/control/authz";
import { limitSession } from "@/app/lib/control/rate";
import { readLaunch } from "@/app/lib/control/read/launch";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const auth = await requireActor(req, { role: "viewer", mutating: false });
  if (!auth.ok) return auth.response;
  const limited = await limitSession("search", auth.actor.sessionId);
  if (limited) return limited;
  const read = await readLaunch(auth.sql);
  return NextResponse.json(read, { status: read.state === "not_checked" ? 503 : 200, headers: { "cache-control": "no-store" } });
}
