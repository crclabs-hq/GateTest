/**
 * GET  /api/admin/dead-repos            — repositories whose webhook scans are suppressed (or counting toward it):
 *                                         why, since when, how many events were held back (lib/dead-repo-guard.js).
 * POST /api/admin/dead-repos { host, repository } — clear one by hand (it also clears itself on the next
 *                                         successful scan or an App reinstall).
 *
 * Auth: requireAdminRouteAsync, like every /api/admin/* route.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { getDb } from "@/app/lib/db";
const { listDeadRepos, clearDeadRepo, DEAD_REPO_THRESHOLD } = require("@/app/lib/dead-repo-guard") as {
  listDeadRepos: (sql: unknown) => Promise<unknown[]>;
  clearDeadRepo: (sql: unknown, o: { host: string; repository: string }) => Promise<boolean>;
  DEAD_REPO_THRESHOLD: number;
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store" } as const;
const reply = (body: Record<string, unknown>, status: number) => NextResponse.json(body, { status, headers: NO_STORE });

export async function GET(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req);
  if (refused) return refused;
  if (!process.env.DATABASE_URL) return reply({ ok: false, state: "not_checked", error: "persistence unavailable (DATABASE_URL unset)" }, 503);
  try {
    const repos = await listDeadRepos(getDb());
    return reply({ ok: true, threshold: DEAD_REPO_THRESHOLD, repos }, 200);
  } catch (err) {
    console.error("[admin/dead-repos] list failed:", err instanceof Error ? err.message : String(err));
    return reply({ ok: false, state: "not_checked", error: "could not read the dead-repository list" }, 503);
  }
}

export async function POST(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true });
  if (refused) return refused;
  let body: { host?: unknown; repository?: unknown };
  try {
    body = await req.json();
  } catch {
    return reply({ ok: false, error: "invalid JSON body" }, 400);
  }
  const host = typeof body?.host === "string" ? body.host : "";
  const repository = typeof body?.repository === "string" ? body.repository.trim() : "";
  if (!host || !repository) return reply({ ok: false, error: "host and repository required" }, 400);
  if (!process.env.DATABASE_URL) return reply({ ok: false, error: "persistence unavailable (DATABASE_URL unset)" }, 503);
  try {
    const cleared = await clearDeadRepo(getDb(), { host, repository });
    return cleared ? reply({ ok: true, cleared: true }, 200) : reply({ ok: false, cleared: false, error: "no such entry" }, 404);
  } catch (err) {
    console.error("[admin/dead-repos] clear failed:", err instanceof Error ? err.message : String(err));
    return reply({ ok: false, error: "could not clear the entry, try again" }, 503);
  }
}
