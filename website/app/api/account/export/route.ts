/**
 * GET /api/account/export?format=json|sarif|pdf — one-click full data export for the
 * signed-in account: every scan and finding it holds, never another tenant's.
 * Identity is the VERIFIED session e-mail, never a query parameter.
 */
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { emailNotVerified, sessionAccount } from "@/app/lib/verified-account";
import { publicError } from "@/app/lib/api-error";

const exporter = require("../../../../../src/core/export-account.js") as {
  planExport: (
    account: unknown, format: string, sql: unknown, deps: { withTenantTransaction: unknown },
  ) => Promise<{ status: number; body: unknown; contentType?: string; filename?: string; scanIds?: string[] }>;
};
const { withTenantTransaction } = require("@/app/lib/tenant-rls");
const { recordAccountExportDownloaded } = require("@/app/lib/scan-evidence-hooks") as {
  recordAccountExportDownloaded: (sql: unknown, o: Record<string, unknown>) => Promise<unknown>;
};

export const dynamic = "force-dynamic";
const NO_STORE = { "cache-control": "no-store" };

export async function GET(req: NextRequest) {
  const account = await sessionAccount();
  if (account.state === "signed_out") return NextResponse.json({ error: "Sign in to export your data" }, { status: 401, headers: NO_STORE });
  if (account.state === "unverified") return emailNotVerified();
  const format = (req.nextUrl.searchParams.get("format") || "json").toLowerCase();
  try {
    const sql = getDb();
    const plan = await exporter.planExport(account, format, sql, { withTenantTransaction });
    if (plan.status !== 200) return NextResponse.json(plan.body, { status: plan.status, headers: NO_STORE });
    try { await recordAccountExportDownloaded(sql, { account, scanIds: plan.scanIds, format, req }); } catch (evErr) { // error-ok — evidence logging must never fail a completed export
      console.warn("[api/account/export] evidence write failed:", evErr instanceof Error ? evErr.message : String(evErr));
    }
    const payload = Buffer.isBuffer(plan.body) ? new Uint8Array(plan.body) : JSON.stringify(plan.body, null, 2);
    return new NextResponse(payload, {
      status: 200,
      headers: {
        ...NO_STORE,
        "content-type": plan.contentType as string,
        "content-disposition": `attachment; filename="${plan.filename}"`,
      },
    });
  } catch (err) {
    return NextResponse.json(publicError(err, "export_unavailable", "account/export"), { status: 503, headers: NO_STORE });
  }
}
