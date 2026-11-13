/**
 * GET /api/medic/status — the medic board, read-only, admin-gated.
 *
 * The one place an operator (or an OUTSIDE monitor with the admin token)
 * reads the platform self-test board: every case's three-state verdict
 * with evidence, how long a red has been red, the last sweep, and the three
 * controls — `autopilot` (on by default), `surgeon` and `fixer` (each off
 * by default; the AI-spending rungs of KI #119 rung a, each armed only by
 * its own deliberate controls row — docs/ops/MEDIC.md). When the box cron
 * dies nothing inside can page,
 * so `medic:heartbeat` going stale HERE is the externally visible alarm.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "../../../lib/db";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";

const medicStore = require("@/app/lib/medic/store") as {
  ensureMedicTables: (sql: unknown) => Promise<void>;
  readBoard: (sql: unknown) => Promise<unknown[]>;
  lastRunStartedAt: (sql: unknown) => Promise<Date | null>;
  autopilotEnabled: (sql: unknown) => Promise<boolean>;
  surgeonEnabled: (sql: unknown) => Promise<boolean>;
  fixerEnabled: (sql: unknown) => Promise<boolean>;
};

export async function GET(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req);
  if (refused) return refused;

  const sql = getDb();
  try {
    await medicStore.ensureMedicTables(sql);
  } catch (err) {
    // ADR-003: the migration runner owns the medic tables. A database behind the schema is
    // not checked, never an empty board that reads as healthy.
    const code = err && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
    if (code !== "schema_not_checked") throw err;
    console.error("[api/medic/status] MEDIC_SCHEMA_NOT_CHECKED:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { state: "not_checked", reason: "medic schema not checked", timestamp: new Date().toISOString() },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  const [board, lastRunAt, autopilot, surgeon, fixer] = await Promise.all([
    medicStore.readBoard(sql),
    medicStore.lastRunStartedAt(sql),
    medicStore.autopilotEnabled(sql),
    medicStore.surgeonEnabled(sql),
    medicStore.fixerEnabled(sql),
  ]);

  return NextResponse.json(
    {
      board,
      lastRunAt: lastRunAt ? lastRunAt.toISOString() : null,
      autopilot,
      surgeon,
      fixer,
      timestamp: new Date().toISOString(),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
