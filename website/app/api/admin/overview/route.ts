/**
 * GET /api/admin/overview
 *
 * Admin only (requireAdminRouteAsync — the same guard as every /api/admin/*
 * route; anyone else gets its 401/403 and no facts). Backs the Overview: the
 * verdict, Next actions and every panel come from this ONE payload, so they
 * cannot disagree (docs/admin-audit/05-synthesis.md §1, §6 PR 3). The reads
 * live in lib/admin-overview.ts.
 *
 * Each response carries a server-issued `x-request-id`; every read that
 * failed — a panel's own, or one nested inside it ("integrations.marketplace")
 * — is logged under that id, so the id printed on the page finds the server
 * line. (Was: top-level panels only, so a failed Marketplace or Tallrig read
 * was never logged; review of Gluecron #6490.) No secret value, connection string or env value is ever in
 * the body — secret names only, by console id.
 */

import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { getOverviewFacts } from "@/app/lib/admin-overview";
import { failedReads } from "@/app/lib/admin-overview-model";
import { classifyGithubAppHealth, fetchGithubAppRaw } from "@/app/lib/github-app-delivery-health";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req);
  if (refused) return refused;

  const requestId = `ov_${randomUUID()}`;
  // GitHub's delivery log is read in parallel with the DB reads, then judged against our own newest accepted push.
  const [facts, rawGithub] = await Promise.all([getOverviewFacts(), fetchGithubAppRaw()]);
  const queue = facts.panels?.queue;
  facts.githubApp = classifyGithubAppHealth(rawGithub, {
    lastAcceptedAt: queue && queue.state === "ok" ? queue.value.lastDeliveryAt : null,
  });
  for (const f of failedReads(facts.panels)) console.error(`[admin-overview] ${requestId} ${f.at} read failed: ${f.reason}`);
  return NextResponse.json(facts, { headers: { "Cache-Control": "no-store", "x-request-id": requestId } });
}
