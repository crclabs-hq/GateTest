/**
 * POST /api/finding/dismiss
 *
 * Customer-supplied feedback that a specific finding is noise / intended
 * / not actionable. Persisted to finding_dismissals (see
 * finding-feedback-store.ts) so the confidence-calibrator trainer can
 * re-weight rules over time.
 *
 *   POST /api/finding/dismiss
 *     body: {
 *       scanId?: string,            // Stripe PI or queue id (optional)
 *       rule:    string,            // required — e.g. "security:eval"
 *       file?:   string,
 *       line?:   number,
 *       reason?: "false-positive" | "intended" | "wont-fix" | "test-only" | "deprecated" | "other",
 *       comment?: string,           // free-text, ≤500 chars
 *     }
 *   →
 *     200 { ok: true, id }
 *     400 { ok: false, error }  — validation failure
 *     503 { ok: false, error }  — DATABASE_URL unset / persistence unavailable
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { recordDismissal, VALID_REASONS } from "@/app/lib/finding-feedback-store";
import { clientIp } from "@lib/client-ip";
import { dbLimiter } from "@/app/lib/db-rate-limit";
import { authenticateTelemetryKey } from "@/app/lib/api-key";
import { getDb } from "@/app/lib/db";
import { ownerForDismissal } from "@/app/lib/noise-dismissals";
import * as usageLedger from "@/app/lib/usage-ledger";

const _dismissLimiter = dbLimiter({ namespace: "finding-dismiss", preset: "dismiss", failMode: "open" });
const MAX_BODY_BYTES = 32 * 1024;

/** The owner lookup reads usage_events, which a database that has never metered a call lacks. */
async function ensureLedgerTable(): Promise<void> {
  try {
    await usageLedger.ensureSchema();
  } catch {
    // error-ok: no readable ledger means an ownerless dismissal, as before
  }
}

// auth-public — customer feedback ingest. A key, when presented, only attributes
// the dismissal to its owner (noise-dismissals.js); it never gates or rejects.
// Customers dismiss a noisy finding without an account (CLI, MCP and the free funnel all have no session); the
// endpoint returns nobody's data and is per-IP rate limited above.
export async function POST(req: NextRequest) {
  const _rl = await _dismissLimiter.guard(req);
  if (!_rl.allowed) {
    return NextResponse.json(_rl.body, {
      status: _rl.status ?? 429,
      headers: _rl.headers as Record<string, string>,
    });
  }
  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { ok: false, error: read.status === 413 ? "Request body too large" : "Invalid request body" },
      { status: read.status },
    );
  }
  const body = read.body as {
    scanId?: string;
    rule?: string;
    file?: string;
    line?: number;
    reason?: string;
    comment?: string;
  };

  if (!body || typeof body.rule !== "string" || !body.rule.trim()) {
    return NextResponse.json(
      { ok: false, error: "missing required field: rule" },
      { status: 400 },
    );
  }

  if (body.reason && !VALID_REASONS.has(body.reason)) {
    return NextResponse.json(
      {
        ok: false,
        error: `invalid reason — expected one of: ${Array.from(VALID_REASONS).join(", ")}`,
      },
      { status: 400 },
    );
  }

  if (body.comment && body.comment.length > 500) {
    return NextResponse.json(
      { ok: false, error: "comment too long (max 500 chars)" },
      { status: 400 },
    );
  }

  const ip = clientIp(req);
  await ensureLedgerTable();
  // Owner: a valid key wins; else the owner stored for the named scan (never a
  // client-sent owner); else anonymous, as before.
  const ownerHash = await ownerForDismissal({
    req,
    authenticate: authenticateTelemetryKey,
    getSql: getDb,
    scanId: body.scanId,
  });

  const result = await recordDismissal({
    scanId: body.scanId,
    rule: body.rule,
    file: body.file,
    line: body.line,
    reason: body.reason,
    comment: body.comment,
    ip,
    ownerHash,
  });

  if (!result.ok) {
    const status = result.reason?.startsWith("persistence unavailable") ? 503 : 400;
    return NextResponse.json(
      { ok: false, error: result.reason || "failed to record dismissal" },
      { status },
    );
  }

  return NextResponse.json({ ok: true, id: result.id });
}
