/**
 * POST /api/feedback
 *
 * Customer feedback ingest for the two automated loops (Craig 2026-09-16,
 * "bad feedback must reach us before it reaches a review site"):
 *   - <ScanFeedback> — "Was this scan useful?" under every hosted result
 *   - <FindingWrong> — the "Wrong?" link on a finding row
 *
 *   body: {
 *     surface: string,            // required — "repo" | "web" | "wp" | "preview" | "finding" | …
 *     rating:  "up" | "down",     // required
 *     scanId?: string,
 *     tier?:   string,
 *     rule?:   string,            // finding surface: module or module:rule
 *     text?:   string,            // redacted (secrets, e-mails) and capped at 1,000 chars before storage
 *     page?:   string,            // path only; the query string is dropped
 *   }
 *   →
 *     200 { ok: true, stored: true, escalated: boolean, escalation: "escalated"|"skipped"|"not_checked", checked: boolean, reason?, ref? }
 *     400 { ok: false, error }   — missing surface / rating, bad shape
 *     429 { error, retryAfter }  — per-IP limit (lib/rate-limit.js + Postgres count)
 *     503 { ok: false, error }   — DATABASE_URL unset
 *
 * Escalation (feedback-escalation.js): a down rating with text opens a
 * Merjax issue on ccantynz/gatetest via HostBridge; a finding-wrong click
 * opens or comments on a "Possible false positive: <rule>" issue. It reads
 * the GateTest vault token (ADR-007: MERJAX_FEEDBACK_TOKEN / MERJAX_API_TOKEN
 * / MERJAX_TOKEN). When none is configured, or the call fails, the event is
 * still stored and the response reports `escalation: "not_checked"`,
 * `checked: false`, `escalated: false` with the reason — the customer's
 * request never fails because of our side.
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { getDb } from "@/app/lib/db";
import { clientKey } from "@lib/client-ip";

type Sql = ReturnType<typeof getDb>;

interface FeedbackEvent {
  surface: string;
  rating: "up" | "down";
  tier: string | null;
  scanId: string | null;
  rule: string | null;
  page: string | null;
  text: string | null;
  ip?: string;
}

interface Decision {
  kind: "none" | "issue" | "comment";
  reason?: string;
  title?: string;
  label?: string;
  issueNumber?: number;
}

interface EscalationOutcome {
  status: "escalated" | "skipped" | "not_checked";
  checked: boolean;
  escalated: boolean;
  reason?: string;
  credentialRefused?: boolean;
  issueNumber?: number;
  ref?: string | null;
}

const { createLimiter, PRESETS } = require("@lib/rate-limit") as {
  createLimiter: (opts: {
    windowMs: number;
    maxRequests: number;
    dbBackedFn?: (key: string, windowMs: number) => Promise<{ count: number; ttl: number }>;
  }) => {
    guard: (req: NextRequest) => Promise<{ allowed: boolean; status?: number; body?: Record<string, unknown>; headers?: Record<string, string> }>;
  };
  PRESETS: Record<string, { windowMs: number; maxRequests: number }>;
};
const { redactForLog } = require("@/app/lib/api-error") as {
  redactForLog: (text: string) => string;
};
const { validateFeedbackBody } = require("@/app/lib/feedback-redact") as {
  validateFeedbackBody: (body: unknown) => { ok: true; event: FeedbackEvent } | { ok: false; status: 400; error: string };
};
const { recordFeedback, ensureFeedbackSchema, markEscalated, countRecentByIp, findRecentEscalation } = require("@/app/lib/feedback-store") as {
  ensureFeedbackSchema: (sql: Sql) => Promise<void>;
  recordFeedback: (sql: Sql, event: FeedbackEvent) => Promise<string | null>;
  markEscalated: (sql: Sql, id: string | null, o: { issueNumber?: number; ref?: string | null }) => Promise<boolean>;
  countRecentByIp: (sql: Sql, ip: string, windowMs: number) => Promise<{ count: number; ttl: number }>;
  findRecentEscalation: (sql: Sql, rule: string, days: number) => Promise<{ issueNumber: number; ref: string | null } | null>;
};
const {
  escalationDecision,
  escalate,
  isIssueOpen,
  resolveFeedbackToken,
  createFeedbackBridge,
  DEDUPE_DAYS,
} = require("@/app/lib/feedback-escalation") as {
  escalationDecision: (event: FeedbackEvent, prior?: { issueNumber: number } | null) => Decision;
  escalate: (o: { decision: Decision; event: FeedbackEvent; rowId: string | null; bridge?: unknown; token?: string | null }) => Promise<EscalationOutcome>;
  isIssueOpen: (o: { bridge?: unknown; token?: string | null; issueNumber: number }) => Promise<boolean>;
  resolveFeedbackToken: () => { token: string | null; source: string | null };
  createFeedbackBridge: (o: { token: string }) => unknown;
  DEDUPE_DAYS: number;
};

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 64 * 1024;

// Per-IP limit: the in-process bucket plus this IP's rows already in
// feedback_events, so the count survives cold starts. A DB miss throws and
// the limiter falls back to the in-process count rather than blocking.
const _feedbackLimiter = createLimiter({
  ...PRESETS.feedback,
  dbBackedFn: async (ip, windowMs) => {
    if (!process.env.DATABASE_URL) throw new Error("persistence unavailable");
    const sql = getDb();
    // The count reads feedback_events, which a database that has never taken a feedback row lacks.
    await ensureFeedbackSchema(sql);
    return countRecentByIp(sql, ip, windowMs);
  },
});

async function runEscalation(sql: Sql, event: FeedbackEvent, rowId: string | null): Promise<EscalationOutcome> {
  const first = escalationDecision(event, null);
  if (first.kind === "none") return { status: "skipped", checked: true, escalated: false, reason: first.reason };
  try {
    // Vault secret rendered into platform.env (ADR-007); unset reports NOT CHECKED without failing the customer's request.
    const auth = resolveFeedbackToken();
    if (!auth.token) {
      console.warn(`[feedback] stored row ${rowId} — escalation not checked: no git host credential configured`);
      return { status: "not_checked", checked: false, escalated: false, reason: "no git host credential configured" };
    }
    const bridge = createFeedbackBridge({ token: auth.token });
    if (!bridge) {
      return { status: "not_checked", checked: false, escalated: false, reason: "no git host credential configured" };
    }
    let prior: { issueNumber: number } | null = null;
    if (event.surface === "finding" && event.rule) {
      const recent = await findRecentEscalation(sql, event.rule, DEDUPE_DAYS);
      if (recent && (await isIssueOpen({ bridge, issueNumber: recent.issueNumber }))) prior = recent;
    }
    const decision = escalationDecision(event, prior);
    const outcome = await escalate({ decision, event, rowId, bridge });
    if (outcome.escalated) {
      try {
        await markEscalated(sql, rowId, { issueNumber: outcome.issueNumber, ref: outcome.ref });
      } catch (stampErr) {
        console.warn(`[feedback] escalated row ${rowId} (issue #${outcome.issueNumber}) but markEscalated failed: ${redactForLog(stampErr instanceof Error ? stampErr.message : String(stampErr))}`);
      }
      return outcome;
    }
    console.warn(`[feedback] stored row ${rowId} but could not escalate: ${redactForLog(String(outcome.reason || "unknown"))}`);
    // A refused credential is said as such, never folded into a generic failure (Doctrine 1).
    return {
      status: "not_checked",
      checked: false,
      escalated: false,
      reason: outcome.credentialRefused ? "git host refused the credential" : "escalation did not complete",
    };
  } catch (err) {
    console.warn(`[feedback] stored row ${rowId} but could not escalate: escalation failed: ${redactForLog(err instanceof Error ? err.message : String(err))}`);
    return { status: "not_checked", checked: false, escalated: false, reason: "escalation failed" };
  }
}

// auth-public — customer feedback ingest. The free funnel, the paid result
// page and the finding rows all post here without an account; the endpoint
// returns nobody's data and is per-IP rate limited above.
export async function POST(req: NextRequest) {
  const _rl = await _feedbackLimiter.guard(req);
  if (!_rl.allowed) {
    return NextResponse.json(_rl.body, { status: _rl.status ?? 429, headers: _rl.headers as Record<string, string> });
  }

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { ok: false, error: read.status === 413 ? "Request body too large" : "Invalid request body" },
      { status: read.status },
    );
  }
  const body = read.body;

  const validated = validateFeedbackBody(body);
  if (!validated.ok) {
    return NextResponse.json({ ok: false, error: validated.error }, { status: 400 });
  }

  if (!process.env.DATABASE_URL) {
    return NextResponse.json(
      { ok: false, error: "persistence unavailable (DATABASE_URL unset)" },
      { status: 503 },
    );
  }

  // The row's ip is the limiter's key (clientKey: IPv4, or the IPv6 /64), so
  // countRecentByIp above counts exactly the rows the limiter keys on.
  const event: FeedbackEvent = { ...validated.event, ip: clientKey(req) };
  let sql: Sql;
  let rowId: string | null;
  try {
    sql = getDb();
    rowId = await recordFeedback(sql, event);
  } catch (err) {
    console.warn("[feedback] recordFeedback failed:", redactForLog(err instanceof Error ? err.message : String(err)));
    return NextResponse.json({ ok: false, error: "could not record feedback" }, { status: 500 });
  }

  const outcome = await runEscalation(sql, event, rowId);
  return NextResponse.json({
    ok: true,
    stored: true,
    id: rowId,
    escalated: outcome.escalated,
    escalation: outcome.status,
    checked: outcome.checked,
    ...(outcome.escalated ? { ref: outcome.ref ?? null } : { reason: outcome.reason }),
  });
}
