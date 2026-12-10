/**
 * GET /api/scan/request/:id — poll one enqueued request scan (ADR-010 stage 3, GT-F.116).
 * Reads the queue row only; this route holds no engine import. A preview row is shaped into the
 * body the free preview has always returned.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { shapePreviewResult } from "@/app/lib/preview-result-shape";
import { clientKey } from "@lib/client-ip";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handleScanRequestGet } = require("@/app/lib/scan-request-handlers") as {
  handleScanRequestGet: (a: { eventId: string; requesterKey: string; sql: unknown }) => Promise<{ status: number; body: Record<string, unknown>; headers: Record<string, string> }>;
};

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const eventId = decodeURIComponent(id);
  const out = await handleScanRequestGet({ eventId, requesterKey: clientKey(req), sql: getDb() });
  const body = out.body as { state?: string; result?: unknown; repository?: string };
  if (out.status === 200 && body.state === "completed" && body.result && eventId.startsWith("req:preview:")) {
    const shaped = shapePreviewResult(body.result as Parameters<typeof shapePreviewResult>[0], String(body.repository || "").replace(/^[^/]+\//, ""));
    return NextResponse.json({ ...shaped.body, state: shaped.status === 200 ? "completed" : "not_checked" }, { status: shaped.status, headers: out.headers });
  }
  return NextResponse.json(out.body, { status: out.status, headers: out.headers });
}
