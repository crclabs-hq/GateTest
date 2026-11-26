/**
 * Sentry → production-error INTAKE for the medic
 *
 * POST /api/heal/sentry-webhook
 *
 * Receives Sentry issue alert webhooks. When a new production error fires,
 * this route:
 *   1. Verifies the HMAC-SHA256 signature (fails closed if unset)
 *   2. Extracts file, line, error type, message, and stack frames
 *   3. Writes ONE heal_log row in status `observed` (lib/heal/store.js is
 *      the one definition of that table; idempotent on the Sentry issue id)
 *
 * That is all. KI #119 rung (a), 2026-10-24: until then this route
 * diagnosed synchronously on the platform's AI key and opened a GitHub
 * issue on a repository whose main is FROZEN — nothing a human acted on —
 * and the response said `healed: true` (Doctrine #1: it had healed
 * nothing). The diagnosis and the draft PR now happen in the medic sweep
 * (website/app/lib/medic/surgeon.js) at the next tick — up to
 * SWEEP_MIN_INTERVAL_MINUTES later, not in under a minute — under the
 * medic's controls and budgets (docs/ops/MEDIC.md). This route spends
 * nothing and opens nothing.
 *
 * Sentry contract: 200 on our own failures (a store outage is reported in
 * the body as `ok: false, observed: false, reason`, never a 5xx that makes
 * Sentry retry); 401 on a bad or missing signature; 400 on a body that is
 * not JSON. Stored frames are whitelisted to filename / function / lineno /
 * colno / context_line — never a raw Sentry frame, which can carry `vars` —
 * and every filename is the mapped repo path or absent.
 *
 * Configure in Sentry: Project Settings → Integrations → Webhooks → add URL.
 * Set SENTRY_WEBHOOK_SECRET_HEAL to the secret Sentry shows.
 */

import { NextRequest, NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { getDb } from "@/app/lib/db";

const healStore = require("@/app/lib/heal/store") as {
  ensureHealLogTable: (sql: unknown) => Promise<void>;
  observeSentryIssue: (sql: unknown, target: HealTarget, opts?: { now?: Date }) => Promise<{ id: number; created: boolean }>;
};
// The ONE Sentry-frame-path → repository-path mapping, shared with the
// surgeon (re-review of PR 6956, note 5; review of PR 6958, D1): target.file,
// EVERY stored frame filename and the culprit's file half go through it, so
// heal_log holds a repo path or an honest refusal — a refused frame loses
// its filename, a refused culprit keeps only its function half — and never
// a raw box path or a webpack-internal URL (they would otherwise reach the
// PR body, the escalation email and the model prompt).
const { repoPathFor } = require("@/app/lib/heal/repo-path") as {
  repoPathFor: (file: string) => { ok: true; path: string } | { ok: false; reason: string };
};

// ─────────────────────────────────────────────────────────────────────────────
// Signature verification
// ─────────────────────────────────────────────────────────────────────────────

function verifySignature(body: string, header: string | null, secret: string): boolean {
  if (!secret) return false;
  if (!header) return false;
  const expected = createHmac("sha256", secret)
    .update(body, "utf-8")
    .digest("hex");
  const a = Buffer.from(header, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  return a.length === b.length && timingSafeEqual(a, b);
}

// ─────────────────────────────────────────────────────────────────────────────
// Payload extraction
// ─────────────────────────────────────────────────────────────────────────────

interface SentryFrame {
  filename?: string;
  absPath?: string;
  abs_path?: string;
  lineno?: number;
  colno?: number;
  function?: string;
  inApp?: boolean;
  context_line?: string;
  contextLine?: string;
}

/** What heal_log keeps of a frame — the same five fields, nothing else. */
interface StoredFrame {
  filename?: string;
  function?: string;
  lineno?: number;
  colno?: number;
  context_line?: string;
}

/**
 * Whitelist a frame before it is stored (review N2, PR 6956): a Sentry frame
 * can carry `vars` — local variables, which may hold a token or a
 * password — and heal_log is read by the medic, the PR body and the
 * escalation email. Only the five fields a diagnosis needs survive.
 */
function storedFrame(f: SentryFrame): StoredFrame {
  const out: StoredFrame = {};
  const rawName = typeof f.filename === "string" ? f.filename : (typeof f.absPath === "string" ? f.absPath : f.abs_path);
  if (typeof rawName === "string") {
    const mapped = repoPathFor(rawName);
    if (mapped.ok) out.filename = mapped.path; // refused → no filename at all
  }
  if (typeof f.function === "string") out.function = f.function;
  if (typeof f.lineno === "number") out.lineno = f.lineno;
  if (typeof f.colno === "number") out.colno = f.colno;
  const ctx = typeof f.context_line === "string" ? f.context_line : f.contextLine;
  if (typeof ctx === "string") out.context_line = ctx;
  return out;
}

/**
 * Sentry's culprit is "<file> in <function>" (or just a transaction name).
 * The file half goes through the mapping; refused, only the function half
 * is kept, so the stored culprit never carries a box path.
 */
function safeCulprit(raw: string): string {
  const [filePart, ...rest] = raw.split(" in ");
  const fn = rest.join(" in ").trim();
  const mapped = repoPathFor(filePart.trim());
  if (mapped.ok) return fn ? `${mapped.path} in ${fn}` : mapped.path;
  return fn;
}

/** The shape lib/heal/store.js stores as target_json for the surgeon. */
interface HealTarget {
  errorType: string;
  message: string;
  culprit: string;
  /** Repo-relative (website/… or src/…) or "" when the mapping refused the frame path. */
  file: string;
  /** The mapping's refusal reason when `file` is ""; never echoes the raw path. */
  fileRefused: string | null;
  lineno: number | null;
  functionName: string;
  frames: StoredFrame[];
  issueUrl: string;
  issueTitle: string;
  repoName: string | null;
  sentryIssueId: string;
}

function extractHealTarget(payload: Record<string, unknown>): HealTarget | null {
  const data = payload.data as Record<string, unknown> | undefined;
  const issue = (data?.issue || payload.issue) as Record<string, unknown> | undefined;
  if (!issue) return null;

  const meta = (issue.metadata || {}) as Record<string, string>;
  const title = String(issue.title || "");
  const culprit = String(issue.culprit || "");
  const permalink = String(issue.permalink || issue.url || "");
  const issueId = String(issue.id || "");

  // Extract frames from the latest event if present
  const event = issue.lastEvent as Record<string, unknown> | undefined;
  const exception = (event?.exception as Record<string, unknown> | undefined)?.values as unknown[] | undefined;
  let frames: SentryFrame[] = [];
  if (exception && exception.length > 0) {
    const exc = exception[exception.length - 1] as Record<string, unknown>;
    const rawFrames = (exc.stacktrace as Record<string, unknown> | undefined)?.frames;
    // A payload whose frames is not an array is "no frames", not a 500
    // (review of PR 6958, N4: `frames: "nope"` threw at .filter).
    frames = Array.isArray(rawFrames) ? (rawFrames.filter((f) => f && typeof f === "object") as SentryFrame[]) : [];
  }

  const inAppFrames = frames.filter(f => f.inApp !== false && (f.filename || f.absPath || f.abs_path));
  const topFrame: SentryFrame = inAppFrames[inAppFrames.length - 1] || frames[frames.length - 1] || {};

  const projectSlug = (issue.project as Record<string, string> | undefined)?.slug || null;

  const rawFile = topFrame.filename || topFrame.absPath || topFrame.abs_path || meta.filename || culprit.split(" in ")[0] || "";
  const mapped = repoPathFor(rawFile);

  return {
    errorType: meta.type || title.split(":")[0] || "Error",
    message: meta.value || title,
    culprit: safeCulprit(culprit),
    file: mapped.ok ? mapped.path : "",
    fileRefused: mapped.ok ? null : mapped.reason,
    lineno: topFrame.lineno || null,
    functionName: topFrame.function || meta.function || culprit.split(" in ")[1] || "",
    frames: inAppFrames.slice(-5).map(storedFrame),
    issueUrl: permalink,
    issueTitle: title,
    repoName: projectSlug,
    sentryIssueId: issueId,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Handler
// ─────────────────────────────────────────────────────────────────────────────

export async function POST(req: NextRequest) {
  const rawBody = await req.text();
  const sig = req.headers.get("sentry-hook-signature");

  if (!verifySignature(rawBody, sig, process.env.SENTRY_WEBHOOK_SECRET_HEAL || "")) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  // Only observe new error issues
  const action = payload.action as string | undefined;
  if (action !== "created" && action !== "triggered") {
    return NextResponse.json({ ok: true, skipped: true, reason: `action=${action}` });
  }

  const target = extractHealTarget(payload);
  if (!target) {
    return NextResponse.json({ ok: true, skipped: true, reason: "no issue data" });
  }
  if (!target.sentryIssueId) {
    return NextResponse.json({ ok: true, skipped: true, reason: "no Sentry issue id — cannot observe idempotently" });
  }

  let sql: ReturnType<typeof getDb>;
  try {
    sql = getDb();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[heal/sentry-webhook] not observed — database not configured:", message);
    // HTTP 200 so Sentry does not retry our own fault — but `ok: false`:
    // nothing was observed, and a green `ok` over a lost alert is the
    // fake-pass shape (review N1, PR 6956).
    return NextResponse.json({ ok: false, observed: false, reason: message, file: target.file });
  }

  try {
    await healStore.ensureHealLogTable(sql);
    const { id, created } = await healStore.observeSentryIssue(sql, target, { now: new Date() });
    return NextResponse.json({
      ok: true,
      observed: true,
      created,
      healLogId: id,
      file: target.file,
      next: "diagnosed by the medic surgeon rung at its next sweep, under its budgets (docs/ops/MEDIC.md)",
    });
  } catch (err) {
    // ADR-003: the migration runner owns heal_log. A database behind the schema observed nothing:
    // 503 not_checked (Sentry may retry), never a 200.
    if ((err as { code?: string } | null)?.code === "schema_not_checked") {
      console.error("[heal/sentry-webhook] not observed — schema not checked:", (err as Error).message);
      return NextResponse.json({ ok: false, observed: false, state: "not_checked", reason: (err as Error).message, file: target.file }, { status: 503 });
    }
    // Still a 200 — the signature was verified and Sentry must not retry on
    // our failures — but `ok: false` with the reason: the alert was NOT
    // observed, and `ok: true` over a failed write would be the fake-pass
    // shape (Doctrine #1; review N1, PR 6956).
    const message = err instanceof Error ? err.message : String(err);
    console.error("[heal/sentry-webhook] not observed — heal_log write failed:", message);
    return NextResponse.json({ ok: false, observed: false, reason: message, file: target.file });
  }
}
