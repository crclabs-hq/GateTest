/**
 * GET /api/medic/heartbeat — the medic's externally visible pulse.
 *
 * PUBLIC BY DESIGN (no admin gate): when the box cron dies, nothing inside
 * the box can page, so an OUTSIDE monitor with no credentials must be able
 * to read this (KI #119 phase 2 rung d; the Gluecron schedule
 * the Medic step of .gluecron/workflows/estate-probe.yml is that monitor). It discloses
 * ONLY the last sweep's age, three-state — no board detail of any kind,
 * which stays behind the admin gate on /api/medic/status. Sweep age is
 * the same sensitivity class as /api/platform-status.
 *
 * HTTP status carries the verdict so a bare `curl -f` monitor works:
 * 200 = fresh; 503 = stale OR not_checked (no sweep ever recorded, DB
 * unreadable, DB not configured) — anything that means "the medic is not
 * demonstrably alive" refuses, fail-closed.
 *
 * Because it is public, the unreadable-DB branch says only THAT the store
 * could not be read, never why: a driver or connection message can carry
 * the DB host, the schema state ("relation medic_runs does not exist") or
 * which env var is unset. The detail goes to the server log.
 */

import { NextResponse } from "next/server";
import { getDb } from "../../../lib/db";

const { heartbeatAnswer, HEARTBEAT_STALE_MINUTES } = require("@/app/lib/medic/heartbeat") as {
  heartbeatAnswer: (args: { lastRunAt: Date | null; now?: Date }) => {
    status: "fresh" | "stale" | "not_checked";
    ageMinutes: number | null;
    staleAfterMinutes: number;
    reason?: string;
  };
  HEARTBEAT_STALE_MINUTES: number;
};
const medicStore = require("@/app/lib/medic/store") as {
  lastRunStartedAt: (sql: unknown) => Promise<Date | null>;
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET() {
  let lastRunAt: Date | null = null;
  try {
    lastRunAt = await medicStore.lastRunStartedAt(getDb());
  } catch (err) {
    console.error("[medic/heartbeat] could not read medic_runs:", err instanceof Error ? err.message : String(err));
    const answer = {
      status: "not_checked" as const,
      reason: "could not read medic_runs",
      ageMinutes: null,
      staleAfterMinutes: HEARTBEAT_STALE_MINUTES,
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
