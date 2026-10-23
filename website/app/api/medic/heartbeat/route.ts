/**
 * GET /api/medic/heartbeat — the medic's externally visible pulse.
 *
 * PUBLIC BY DESIGN (no admin gate): when the box cron dies, nothing inside
 * the box can page, so an OUTSIDE monitor with no credentials must be able
 * to read this (KI #119 phase 2 rung d; the Gluecron schedule
 * .gluecron/workflows/medic-heartbeat.yml is that monitor). It discloses
 * ONLY the last sweep's age, three-state — no board detail of any kind,
 * which stays behind the admin gate on /api/medic/status. Sweep age is
 * the same sensitivity class as /api/platform-status.
 *
 * HTTP status carries the verdict so a bare `curl -f` monitor works:
 * 200 = fresh; 503 = stale OR not_checked (no sweep ever recorded, DB
 * unreadable, DB not configured) — anything that means "the medic is not
 * demonstrably alive" refuses, fail-closed.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "../../../lib/db";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { heartbeatAnswer } = require("@/app/lib/medic/heartbeat") as {
  heartbeatAnswer: (args: { lastRunAt: Date | null; now?: Date }) => {
    status: "fresh" | "stale" | "not_checked";
    ageMinutes: number | null;
    staleAfterMinutes: number;
    reason?: string;
  };
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const medicStore = require("@/app/lib/medic/store") as {
  lastRunStartedAt: (sql: unknown) => Promise<Date | null>;
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(_req: NextRequest) {
  let lastRunAt: Date | null = null;
  try {
    lastRunAt = await medicStore.lastRunStartedAt(getDb());
  } catch (err) {
    const answer = {
      status: "not_checked" as const,
      reason: `could not read medic_runs: ${err instanceof Error ? err.message : String(err)}`,
      ageMinutes: null,
      staleAfterMinutes: null,
      timestamp: new Date().toISOString(),
    };
    return NextResponse.json(answer, { status: 503, headers: NO_STORE });
  }
  const answer = heartbeatAnswer({ lastRunAt });
  return NextResponse.json(
    { ...answer, timestamp: new Date().toISOString() },
    { status: answer.status === "fresh" ? 200 : 503, headers: NO_STORE },
  );
}
