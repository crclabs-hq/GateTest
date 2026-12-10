/**
 * POST /api/scan/request — the enqueue-and-poll door (ADR-010 stage 3, GT-F.116).
 * Answers 202 with a poll URL; the worker runs the scan. This route holds no engine import.
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { getDb } from "@/app/lib/db";
import { createFreeSuiteGuard } from "@/app/lib/free-suite-limit";
import { clientKey } from "@lib/client-ip";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handleScanRequestPost } = require("@/app/lib/scan-request-handlers") as {
  handleScanRequestPost: (a: { kind: string; body: unknown; requesterKey: string; sql: unknown }) => Promise<{ status: number; body: unknown; headers: Record<string, string> }>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { FREE_SUITE_KINDS } = require("@/app/lib/scan-enqueue-poll") as { FREE_SUITE_KINDS: readonly string[] };

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const guard = createFreeSuiteGuard("scan-request");

// auth-public — the free-suite door: anonymous visitors have no account by design, so it admits only FREE_SUITE_KINDS (a paid
// or keyed kind is refused with unknown-kind and keeps its own authenticated door), is rate limited per client key, caps the
// body at 16 KiB, and only enqueues: the worker reads public repos, and the result comes back from the poll route.
export async function POST(req: NextRequest) {
  const limit = await guard(req);
  if (!limit.allowed) return NextResponse.json({ ok: false, state: "refused", code: "rate_limited" }, { status: 429, headers: limit.headers });
  const read = await readJsonBody(req, { maxBytes: 16 * 1024 });
  if (!read.ok) return NextResponse.json({ ok: false, state: "refused", code: "invalid_request" }, { status: read.status });
  const body = (read.body && typeof read.body === "object" ? read.body : {}) as { kind?: unknown };
  // Anonymous callers may only use the free-suite kinds; the paid and keyed kinds keep their own doors.
  const kind = typeof body.kind === "string" ? body.kind : "preview";
  if (!FREE_SUITE_KINDS.includes(kind)) return NextResponse.json({ ok: false, state: "refused", code: "unknown-kind" }, { status: 400 });
  const out = await handleScanRequestPost({ kind, body, requesterKey: clientKey(req), sql: getDb() });
  return NextResponse.json(out.body, { status: out.status, headers: out.headers });
}
