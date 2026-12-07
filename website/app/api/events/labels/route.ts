/** ADR-025 Stage 2 — Inbound signed finding-label batch receiver (POST /api/events/labels). */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import eventsLabels from "@/app/lib/events-labels";
import labelsStore from "@/app/lib/finding-labels-store";

const NO_STORE = { "Cache-Control": "private, no-store" };
const jsonOut = (body: unknown, status: number) => NextResponse.json(body, { status, headers: NO_STORE });

function logRefusal(status: number, reason: string, rawBody: string) {
  let repo = "-";
  let sha = "-";
  if (Buffer.byteLength(rawBody, "utf8") <= eventsLabels.MAX_BODY_BYTES) {
    try {
      const b = JSON.parse(rawBody);
      const clean = (v: unknown, n: number) => (typeof v === "string" && v ? v.replace(/[^\x21-\x7e]/g, "").slice(0, n) || "-" : "-");
      repo = clean(b && b.repository, 100);
      sha = clean(b && b.mergeSha, 8);
    } catch (err) { console.warn("[events-labels] refusal body unparseable:", err instanceof Error ? err.name : "parse_error"); }
  }
  console.warn(`[events-labels] refused status=${status} reason=${reason} repo=${repo} sha=${sha}`);
}

export async function POST(req: NextRequest) {
  let rawBody: string;
  try { rawBody = await req.text(); } catch (err) {
    console.warn("[api/events/labels] body read failed:", err instanceof Error ? err.name : "read_error");
    return jsonOut({ error: "malformed: cannot read body" }, 400);
  }
  let sql;
  try { sql = getDb(); } catch (err) {
    console.error("[api/events/labels] EVENTS_LABELS_DB_UNAVAILABLE:", err instanceof Error ? err.name : "db_error");
    return jsonOut({ error: "database_unavailable", code: "EVENTS_LABELS_DB_UNAVAILABLE" }, 503);
  }
  let result;
  try {
    result = await eventsLabels.processLabelBatch({
      rawBody, signatureHeader: req.headers.get("x-signal-signature"), env: process.env, sql, labelsStore,
    });
  } catch (err) {
    console.error("[api/events/labels] EVENTS_LABELS_PROCESSING_FAILED:", err instanceof Error ? err.name : "processing_error");
    return jsonOut({ error: "processing_failed", code: "EVENTS_LABELS_PROCESSING_FAILED" }, 500);
  }
  if (result.status === 401 || result.status === 403) {
    logRefusal(result.status, result.body && result.body.error === "stale_batch" ? "stale_batch" : "auth", rawBody);
  }
  const res = jsonOut(result.body, result.status);
  if (result.headers) for (const [k, v] of Object.entries(result.headers)) res.headers.set(k, String(v));
  return res;
}
