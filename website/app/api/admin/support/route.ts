/**
 * /api/admin/support — the data behind /admin/support.
 *
 *   GET   the report (lib/support/admin-report.js): cost from the usage
 *         ledger's support: routes, volume, satisfaction, escalations, and
 *         what the budget gate will do right now
 *   POST  { model: "on" | "off" } — the support model control (default OFF;
 *         lib/support/store.js setModelControl). Arming it is necessary but
 *         not sufficient: GATETEST_SUPPORT_DAILY_AI_BUDGET_USD must also be
 *         set, and the report says so.
 *
 * Auth: requireAdminRouteAsync (lib/admin-guard.ts), the one admin gate; POST is
 * mutating, so it is also same-origin checked. Every answer is no-store.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync, adminLoginOfAsync } from "@/app/lib/admin-guard";
import { getDb } from "@/app/lib/db";

const { supportReport } = require("@/app/lib/support/admin-report") as {
  supportReport: (deps: { sql: unknown; env: Record<string, string | undefined> }) => Promise<Record<string, unknown>>;
};
const store = require("@/app/lib/support/store") as {
  ensureSupportSchema: (sql: unknown) => Promise<void>;
  setModelControl: (sql: unknown, c: { on: boolean; by: string }) => Promise<string>;
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store" };

function notChecked(err: unknown) {
  return (err as { code?: string } | null)?.code === "schema_not_checked";
}

// ADR-003: the migration runner owns the support tables. A database behind the schema is not checked.
function schemaBehind(err: unknown) {
  return NextResponse.json({ ok: false, state: "not_checked", error: "schema not checked", reason: (err as { reason?: string }).reason ?? null }, { status: 503, headers: NO_STORE });
}

export async function GET(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req);
  if (refused) return refused;
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ ok: false, error: "persistence unavailable (DATABASE_URL unset)" }, { status: 503, headers: NO_STORE });
  }
  try {
    const report = await supportReport({ sql: getDb(), env: process.env });
    return NextResponse.json({ ok: true, ...report }, { headers: NO_STORE });
  } catch (err) {
    if (notChecked(err)) return schemaBehind(err);
    console.warn("[admin/support] report failed:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ ok: false, error: "could not load the support report" }, { status: 500, headers: NO_STORE });
  }
}

export async function POST(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true });
  if (refused) return refused;
  let body: { model?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400, headers: NO_STORE });
  }
  if (body.model !== "on" && body.model !== "off") {
    return NextResponse.json({ ok: false, error: 'model must be "on" or "off"' }, { status: 400, headers: NO_STORE });
  }
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ ok: false, error: "persistence unavailable (DATABASE_URL unset)" }, { status: 503, headers: NO_STORE });
  }
  try {
    const sql = getDb();
    await store.ensureSupportSchema(sql);
    const value = await store.setModelControl(sql, { on: body.model === "on", by: await adminLoginOfAsync(req) });
    return NextResponse.json({ ok: true, model: value }, { headers: NO_STORE });
  } catch (err) {
    if (notChecked(err)) return schemaBehind(err);
    console.warn("[admin/support] control write failed:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ ok: false, error: "could not change the control" }, { status: 500, headers: NO_STORE });
  }
}
