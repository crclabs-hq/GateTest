/**
 * Nightly estate sweep (ADR-012 stage A).
 *
 * POST /api/estate/sweep   Authorization: Bearer $CRON_SECRET
 *
 * Enqueues one host=gluecron scan per repository in the estate registry
 * (website/app/data/estate-repos.json), idempotent per repository per UTC day
 * (the queue's event_id unique key). Driven by gatetest-estate-sweep.timer.
 * The worker drains the rows like any push; the answer here is per repository:
 * enqueued, duplicate, or not_checked with the reason.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { merjaxEnv } from "@/app/lib/git-host-config";
import { resolveBaseBranchSha } from "@/app/lib/gluecron-client";

/* eslint-disable @typescript-eslint/no-require-imports */
const scanWorker = require("@/app/lib/scan-worker") as { isAuthorisedTick: (a: { cronHeader: string | null; isAdmin: boolean; env: NodeJS.ProcessEnv }) => boolean };
const queueStore = require("@/app/lib/scan-queue-store");
const { runEstateSweep } = require("@/app/lib/estate-sweep") as {
  runEstateSweep: (deps: {
    sql: unknown;
    queueStore: unknown;
    resolveHead: (entry: { repo: string }) => Promise<{ sha: string | null; ref?: string; reason?: string }>;
  }) => Promise<{ ok: boolean }>;
};
/* eslint-enable @typescript-eslint/no-require-imports */

export const runtime = "nodejs";

async function resolveHead(entry: { repo: string }): Promise<{ sha: string | null; ref?: string; reason?: string }> {
  const [owner, repo] = entry.repo.split("/");
  const token = merjaxEnv("API_TOKEN") || "";
  if (!token) return { sha: null, reason: "MERJAX_API_TOKEN (or GLUECRON_API_TOKEN) is not set" };
  const head = await resolveBaseBranchSha(owner, repo, "", token);
  return head.sha
    ? { sha: head.sha, ref: `refs/heads/${head.defaultBranch}` }
    : { sha: null, reason: head.reason || "no head sha from the git host" };
}

export async function POST(req: NextRequest) {
  const auth = req.headers.get("authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  // Admin sessions are not accepted here: the sweep is a timer's job only.
  if (!scanWorker.isAuthorisedTick({ cronHeader: bearer || null, isAdmin: false, env: process.env })) {
    return NextResponse.json({ error: "unauthorised" }, { status: 401 });
  }
  let sql;
  try {
    sql = getDb();
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : "db not configured" }, { status: 503 });
  }
  try {
    const out = await runEstateSweep({ sql, queueStore, resolveHead });
    return NextResponse.json(out, { status: 200 });
  } catch (err) {
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : "sweep crashed" }, { status: 200 });
  }
}
