/**
 * GET /api/account/export?format=json|sarif|pdf — one-click full data export for the
 * signed-in account: every scan and finding it holds, never another tenant's.
 * Identity is the VERIFIED session e-mail, never a query parameter. `pdf` answers
 * 501 with state "not_checked" and the reason (no renderer exists; never a fake file).
 */
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { emailNotVerified, sessionAccount } from "@/app/lib/verified-account";
import { publicError } from "@/app/lib/api-error";

const exporter = require("@/app/lib/account-export") as {
  planExport: (
    account: unknown, format: string, sql: unknown,
  ) => Promise<{ status: number; body: unknown; contentType?: string; filename?: string }>;
};

export const dynamic = "force-dynamic";
const NO_STORE = { "cache-control": "no-store" };

export async function GET(req: NextRequest) {
  const account = await sessionAccount();
  if (account.state === "signed_out") return NextResponse.json({ error: "Sign in to export your data" }, { status: 401, headers: NO_STORE });
  if (account.state === "unverified") return emailNotVerified();
  const format = (req.nextUrl.searchParams.get("format") || "json").toLowerCase();
  try {
    const plan = await exporter.planExport(account, format, getDb());
    if (plan.status !== 200) return NextResponse.json(plan.body, { status: plan.status, headers: NO_STORE });
    return new NextResponse(JSON.stringify(plan.body, null, 2), {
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
