/**
 * GET /api/admin/overview
 *
 * Admin only (requireAdminRoute — the same guard as every /api/admin/*
 * route; anyone else gets its 401/403 and no facts). Backs the Overview: the
 * verdict, Next actions and every panel come from this ONE payload, so they
 * cannot disagree (docs/admin-audit/05-synthesis.md §1, §6 PR 3). The reads
 * live in lib/admin-overview.ts.
 *
 * Each response carries a server-issued `x-request-id`; a panel whose read
 * failed is logged under that id, so the id printed on the page finds the
 * server line. No secret value, connection string or env value is ever in
 * the body — secret names only, by console id.
 */

import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { requireAdminRoute } from "@/app/lib/admin-guard";
import { getOverviewFacts } from "@/app/lib/admin-overview";
import { PANEL_KEYS } from "@/app/lib/admin-overview-model";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const refused = requireAdminRoute(req);
  if (refused) return refused;

  const requestId = `ov_${randomUUID()}`;
  const facts = await getOverviewFacts();
  for (const key of PANEL_KEYS) {
    const read = facts.panels[key];
    if (read.state === "failed") console.error(`[admin-overview] ${requestId} ${key} read failed: ${read.reason}`);
  }
  return NextResponse.json(facts, { headers: { "Cache-Control": "no-store", "x-request-id": requestId } });
}
