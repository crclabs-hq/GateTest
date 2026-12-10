/**
 * POST /api/account/audits/redeem { sku, target } (GT-C.8): spend one audit credit of the signed-in
 * account and queue the scan. The account is read from the signed session cookie only.
 */
import { NextRequest, NextResponse } from "next/server";
import { csrfOk } from "@/app/lib/password-auth-http";
import { salesPaused, salesPausedBody } from "@/app/lib/sales-pause";
import { getDb } from "@/app/lib/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const H = { "Cache-Control": "no-store" };

export async function POST(req: NextRequest) {
  if (salesPaused()) return NextResponse.json(salesPausedBody(), { status: 503, headers: H });
  if (!csrfOk(req)) return NextResponse.json({ error: "Cross-site request refused.", code: "invalid_request" }, { status: 403, headers: H });
  const { CUSTOMER_COOKIE_NAME } = require("@/app/lib/customer-session");
  const { accountFromToken } = require("@/app/lib/verified-account");
  const { redeemAuditCredit } = require("@/app/lib/account-audit-redeem");
  const { enqueueScan, ensureScanQueueTable } = require("@/app/lib/scan-queue-store");
  const who = accountFromToken(req.cookies.get(CUSTOMER_COOKIE_NAME)?.value, process.env.SESSION_SECRET || "");
  if (who.state === "signed_out" || !who.login) return NextResponse.json({ error: "Sign in to run an audit.", code: "sign_in_required" }, { status: 401, headers: H });
  let body: { sku?: unknown; target?: unknown };
  try { body = await req.json(); } catch { return NextResponse.json({ error: "Invalid request body", code: "invalid_request" }, { status: 400, headers: H }); }
  const sql = getDb();
  try { await ensureScanQueueTable(sql); } catch {
    return NextResponse.json({ error: "The scan queue could not be checked. Your credit is kept: try again shortly.", code: "audit_queue_failed" }, { status: 503, headers: H });
  }
  const r = await redeemAuditCredit({ sku: body.sku, target: body.target, account: who.login, sql, enqueue: enqueueScan });
  return NextResponse.json(r.body, { status: r.status, headers: H });
}
