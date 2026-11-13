/**
 * Self-scan history endpoint.
 *
 * GET — returns the last N (default 30) self-scan results, most-recent-
 * first. Used by a future trend chart on `/how-it-works`. Reads from
 * the same in-memory store as `/api/internal/self-scan-status`.
 *
 * No POST handler — history is appended as a side effect of POSTs to
 * the status endpoint. That keeps the wire surface area tight and
 * means there's only one place where signed publishes are accepted.
 *
 * See `website/app/lib/self-scan-status.js` for the storage strategy.
 */

import { NextResponse } from "next/server";

const selfScanStatus = require("@/app/lib/self-scan-status");
import * as selfScanStore from "@/app/lib/control/stores/self-scan";
import { getDb } from "@/app/lib/db";

export const dynamic = "force-dynamic";

// auth-public — publishes GateTest's OWN gate history for the public trend chart.
// Writes are the signed POST on /api/internal/self-scan-status; this read is the
// same data the badge already shows anonymously.
export async function GET(): Promise<NextResponse> {
  let sql = null;
  try { sql = getDb(); } catch { /* error-ok: the durable read reports not_checked and falls back to memory */ }
  const { history, source, persistence } = await selfScanStatus.getHistoryDurable({ store: selfScanStore, sql });
  return NextResponse.json(
    {
      source,
      persistence,
      count: history.length,
      limit: selfScanStatus.HISTORY_LIMIT,
      history,
    },
    {
      status: 200,
      headers: { "Cache-Control": "no-store, must-revalidate" },
    },
  );
}
