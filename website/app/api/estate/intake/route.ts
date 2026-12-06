/**
 * ADR-027 Daily Estate Full Scan Intake (GT-F.240).
 *
 * POST /api/estate/intake
 *   Authorization: Bearer <per-repo intake token>
 *   X-GateTest-Repo: <owner>/<repo>
 *   X-GateTest-Commit: <sha> (optional; must match signed provenance when sent)
 *
 * Verifies tenant repo binding, payload byte ceiling, HMAC signature + reportClaims,
 * uncapped `full` suite coverage, and replay timestamp window via
 * `src/core/estate-daily-intake.js`, then persists durably via `estate-intake-store.js`.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";

/* eslint-disable @typescript-eslint/no-require-imports */
const intakeCore = require("../../../../../src/core/estate-daily-intake") as {
  MAX_REPORT_BYTES: number;
  normalizeRepo: (v: unknown) => string;
  verifyEstateReportSubmission: (input: Record<string, unknown>) => {
    ok: boolean;
    accepted: boolean;
    statusCode: number;
    code?: string;
    reason?: string;
    detail?: string;
    notChecked?: string[];
    record?: Record<string, unknown>;
  };
  formatSubmitFailure: (err: unknown) => { exitCode: number; ok: false; message: string };
};

const intakeStore = require("@/app/lib/estate-intake-store") as {
  authenticateIntakeToken: (bearer: string, env?: NodeJS.ProcessEnv) =>
    | { ok: true; repos: string[]; signingKey: string }
    | { ok: false; statusCode: number; code: string; reason: string };
  recordAcceptedEstateReport: (
    sql: unknown,
    record: Record<string, unknown>,
  ) => Promise<
    | { ok: true; duplicate: boolean; id: number | null; record: Record<string, unknown> }
    | { ok: false; status: string; code: string; reason: string }
  >;
};
/* eslint-enable @typescript-eslint/no-require-imports */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEADERS = {
  "cache-control": "private, no-store",
  "x-gatetest-api-version": "v1",
} as const;

const respond = (body: Record<string, unknown>, status: number) =>
  NextResponse.json(body, { status, headers: HEADERS });

async function auditRejection(repo: string, code: string, statusCode: number): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { recordEventIfConfigured } = require("@/app/lib/audit-log-store");
    await recordEventIfConfigured({
      actor: "estate-intake",
      action: "estate_intake.rejected",
      resourceType: "estate_report",
      resourceId: repo || "unknown",
      metadata: { code, statusCode },
    });
  } catch {
    // error-ok — audit write is best-effort and must not hide the rejection answer
  }
}

export async function POST(req: NextRequest) {
  const authHeader = req.headers.get("authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const auth = intakeStore.authenticateIntakeToken(bearer, process.env);
  if (!auth.ok) {
    return respond(
      {
        ok: false,
        accepted: false,
        ...(auth.statusCode === 503 ? { status: "not_checked" } : {}),
        code: auth.code,
      },
      auth.statusCode,
    );
  }

  const contentLength = Number(req.headers.get("content-length") || "0");
  if (Number.isFinite(contentLength) && contentLength > intakeCore.MAX_REPORT_BYTES) {
    return respond({ ok: false, accepted: false, code: "too-large" }, 413);
  }

  let rawBody: string;
  try {
    rawBody = await req.text();
  } catch {
    return respond({ ok: false, accepted: false, code: "unreadable-body" }, 400);
  }

  const payloadBytes = Buffer.byteLength(rawBody, "utf8");
  if (payloadBytes > intakeCore.MAX_REPORT_BYTES) {
    return respond({ ok: false, accepted: false, code: "too-large" }, 413);
  }

  let report: unknown;
  try {
    report = JSON.parse(rawBody);
  } catch {
    return respond({ ok: false, accepted: false, code: "invalid-json" }, 400);
  }

  const headerRepo = req.headers.get("x-gatetest-repo") || "";
  const bodyRepo = report && typeof report === "object" && typeof (report as { repo?: unknown }).repo === "string"
    ? (report as { repo: string }).repo
    : "";
  const repo = intakeCore.normalizeRepo(headerRepo || bodyRepo);
  const commitHeader = req.headers.get("x-gatetest-commit");

  const verified = intakeCore.verifyEstateReportSubmission({
    repo,
    tokenRepo: auth.repos,
    signingKey: auth.signingKey,
    payloadBytes,
    report,
    commitSha: commitHeader ? commitHeader.trim() : undefined,
  });

  if (!verified.ok || !verified.record) {
    const code = verified.code || "rejected";
    const formatted = intakeCore.formatSubmitFailure({
      accepted: false,
      statusCode: verified.statusCode,
      code,
    });
    console.warn(`[estate-intake] ${formatted.message} repo=${repo || "unknown"}`);
    await auditRejection(repo, code, verified.statusCode);
    return respond(
      {
        ok: false,
        accepted: false,
        code,
        ...(Array.isArray(verified.notChecked) ? { notChecked: verified.notChecked } : {}),
      },
      verified.statusCode,
    );
  }

  let sql: unknown;
  try {
    sql = getDb();
  } catch {
    return respond(
      { ok: false, accepted: false, status: "not_checked", code: "intake_store_unavailable" },
      503,
    );
  }

  const persisted = await intakeStore.recordAcceptedEstateReport(sql, verified.record);
  if (!persisted.ok) {
    return respond(
      { ok: false, accepted: false, status: "not_checked", code: persisted.code },
      503,
    );
  }

  return respond(
    {
      ok: true,
      accepted: true,
      duplicate: persisted.duplicate,
      id: persisted.id,
      record: verified.record,
    },
    200,
  );
}
