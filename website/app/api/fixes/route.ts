/**
 * /api/fixes — Public "Fixed by GateTest" registry.
 *
 * GET  /api/fixes           → paginated list of delivered fix PRs
 * GET  /api/fixes?stats=1   → aggregate stats (total PRs, errors, warnings, repos)
 * GET  /api/fixes?page=N    → paginated with page number
 * POST /api/fixes           → log a new fix (internal — requires GATETEST_INTERNAL_TOKEN)
 */

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { getDb } from "@/app/lib/db";

// Timing-safe token compare — matches the pattern used by every other
// secret check in this codebase (admin-auth.ts, github-events.js,
// stripe-webhook/route.ts, events-push.js, self-scan-status.js).
function safeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

const { recordFix, listFixes, getFixStats } = require("@/app/lib/fixes-store");

// The public GET exposes only what the store returns for PUBLIC repositories, narrowed again here to an allow-list:
// no repository name, no hash of one (a short unsalted hash of a name is guessable), no PR link, no free text.
// Raw repo_name / pr_url / message stay in the DB for support and analytics.
const PUBLIC_FIX_FIELDS = ["id", "created_at", "tier", "errors_fixed", "warnings_fixed", "modules_fired"] as const;
function publicFix(fix: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const k of PUBLIC_FIX_FIELDS) out[k] = fix[k];
  return out;
}

// Internal calls from /api/scan/fix authenticate with this token.
// Falls back to GATETEST_ADMIN_PASSWORD so existing infra doesn't need a new env var.
const INTERNAL_TOKEN = process.env.GATETEST_INTERNAL_TOKEN || process.env.GATETEST_ADMIN_PASSWORD || "";

export async function GET(req: NextRequest) {
  try {
    const sql = getDb();
    const { searchParams } = new URL(req.url);

    if (searchParams.get("stats") === "1") {
      const stats = await getFixStats({ sql });
      return NextResponse.json({ ok: true, stats });
    }

    const page = Number(searchParams.get("page") || "1");
    const result = await listFixes({ sql, page });
    const fixes = Array.isArray(result.fixes) ? result.fixes.map(publicFix) : [];
    return NextResponse.json({ ok: true, ...result, fixes });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  // Auth check — internal only
  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!INTERNAL_TOKEN || !safeEqual(token, INTERNAL_TOKEN)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  let body: {
    repoName?: string;
    prUrl?: string;
    tier?: string;
    errorsFixed?: number;
    warningsFixed?: number;
    modulesFired?: string[];
    message?: string;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
  }

  if (!body.repoName || !body.prUrl) {
    return NextResponse.json({ ok: false, error: "repoName and prUrl are required" }, { status: 400 });
  }

  try {
    const sql = getDb();
    const row = await recordFix({
      sql,
      repoName: body.repoName,
      prUrl: body.prUrl,
      tier: body.tier || "full",
      errorsFixed: body.errorsFixed || 0,
      warningsFixed: body.warningsFixed || 0,
      modulesFired: body.modulesFired || [],
      message: body.message || null,
    });
    return NextResponse.json({ ok: true, id: row?.id });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
