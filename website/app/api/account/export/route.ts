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
  FORMATS: string[];
  gatherAccountData: (sql: unknown, email: string) => Promise<unknown>;
  renderJson: (d: unknown) => unknown;
  renderSarif: (d: unknown) => unknown;
  renderPdf: () => { state: string; reason: string };
};

export const dynamic = "force-dynamic";
const NO_STORE = { "cache-control": "no-store" };

export async function GET(req: NextRequest) {
  const account = await sessionAccount();
  if (account.state === "signed_out") return NextResponse.json({ error: "Sign in to export your data" }, { status: 401, headers: NO_STORE });
  if (account.state === "unverified") return emailNotVerified();
  const format = (req.nextUrl.searchParams.get("format") || "json").toLowerCase();
  if (!exporter.FORMATS.includes(format)) {
    return NextResponse.json({ error: "format must be json, sarif or pdf" }, { status: 400, headers: NO_STORE });
  }
  if (format === "pdf") return NextResponse.json(exporter.renderPdf(), { status: 501, headers: NO_STORE });
  try {
    const data = await exporter.gatherAccountData(getDb(), account.email);
    const doc = format === "sarif" ? exporter.renderSarif(data) : exporter.renderJson(data);
    const day = new Date().toISOString().slice(0, 10);
    return new NextResponse(JSON.stringify(doc, null, 2), {
      status: 200,
      headers: {
        ...NO_STORE,
        "content-type": format === "sarif" ? "application/sarif+json; charset=utf-8" : "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="gatetest-export-${day}.${format === "sarif" ? "sarif" : "json"}"`,
      },
    });
  } catch (err) {
    return NextResponse.json(publicError(err, "export_unavailable", "account/export"), { status: 503, headers: NO_STORE });
  }
}
