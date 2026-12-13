/** POST /api/grade/rescan (GT-D.8, D-AN) — dark behind GATETEST_GRADE_PAGES_ENABLED. */
import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { clientIp } from "@lib/client-ip";
import { getDb } from "@/app/lib/db";
import { dbLimiter } from "@/app/lib/db-rate-limit";
import { readJsonBody } from "@/app/lib/json-body";
import { csrfOk } from "@/app/lib/password-auth-http";
const { gradePagesEnabled: isGradePagesEnabled } = require("@/app/lib/grade-page") as { gradePagesEnabled: (e?: Record<string, string | undefined>) => boolean };
const { ALLOWED_KINDS, parsePublicGradeRoute } = require("@/app/lib/grade-page-site") as {
  ALLOWED_KINDS: { REPO: "repo"; SITE: "site" };
  parsePublicGradeRoute: (p: string) => { ok: false } | { ok: true; kind: "repo"; owner: string; repo: string; target: string } | { ok: true; kind: "site"; domain: string; target: string };
};
const { isPublicRepo, SCAN_HOSTS } = require("@/app/lib/scan-history-store") as { isPublicRepo: (sql: unknown, owner: string, repo: string, hostDomain?: string) => Promise<boolean>; SCAN_HOSTS: readonly string[] };
const { literalHostBlockReason } = require("@/app/lib/ssrf-guard") as { literalHostBlockReason: (h: string) => string | null };
const { enqueueScan } = require("@/app/lib/scan-queue-store") as { enqueueScan: (o: Record<string, unknown>) => Promise<{ duplicate: boolean; id: number | null; notChecked?: boolean }> };
const { TRUST } = require("../../../../../src/core/trust-context") as { TRUST: { UNTRUSTED: "untrusted" } };
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const NO_STORE = { "Cache-Control": "private, no-store" };
const COOLDOWN_MS = 15 * 60_000;
const ipLimiter = dbLimiter({ namespace: "grade-rescan-ip", preset: "webScan", failMode: "open" });
const targetLimiter = dbLimiter({ namespace: "grade-rescan-target", preset: { windowMs: COOLDOWN_MS, maxRequests: 1 }, failMode: "open" });

// auth-public — dark behind GATETEST_GRADE_PAGES_ENABLED; bounded by same-origin CSRF check, per-IP and
// 15-minute per-target DB-backed rate limits, isPublicRepo gate, SSRF validation, and fixed trust: 'untrusted' (no AI spend).
export async function POST(req: NextRequest) {
  if (!isGradePagesEnabled(process.env)) return NextResponse.json({ ok: false, code: "not_found" }, { status: 404, headers: NO_STORE });
  if (!csrfOk(req)) return NextResponse.json({ ok: false, code: "forbidden_origin" }, { status: 403, headers: NO_STORE });
  const rl = await ipLimiter.guard(req);
  if (!rl.allowed) return NextResponse.json({ ok: false, code: "rate_limited" }, { status: rl.status || 429, headers: { ...(rl.headers || {}), ...NO_STORE } });
  const read = await readJsonBody(req, { maxBytes: 4 * 1024 });
  if (!read.ok) return NextResponse.json({ ok: false, code: "invalid_request" }, { status: read.status, headers: NO_STORE });
  const body = (read.body && typeof read.body === "object" ? read.body : {}) as Record<string, unknown>;
  const route = body.kind === ALLOWED_KINDS.REPO && typeof body.owner === "string" && typeof body.repo === "string"
    ? parsePublicGradeRoute(`/r/${body.owner}/${body.repo}`)
    : body.kind === ALLOWED_KINDS.SITE && typeof body.domain === "string" ? parsePublicGradeRoute(`/site/${body.domain}`) : { ok: false as const };
  if (!route.ok || (route.kind === ALLOWED_KINDS.SITE && literalHostBlockReason(route.domain))) {
    return NextResponse.json({ ok: false, code: "invalid_target" }, { status: 400, headers: NO_STORE });
  }
  if (route.kind === ALLOWED_KINDS.SITE) {
    return NextResponse.json({ ok: false, state: "not_checked", code: "site_rescan_not_wired" }, { status: 501, headers: NO_STORE });
  }
  let sql: unknown;
  try {
    sql = getDb();
    if (!(await isPublicRepo(sql, route.owner, route.repo, SCAN_HOSTS[0]))) {
      return NextResponse.json({ ok: false, code: "not_found" }, { status: 404, headers: NO_STORE });
    }
  } catch (err) {
    console.error("[api/grade/rescan] GRADE_RESCAN_VISIBILITY_FAILED:", err instanceof Error ? err.message : "visibility_error");
    return NextResponse.json({ ok: false, code: "queue_unavailable" }, { status: 503, headers: NO_STORE });
  }
  const cd = await targetLimiter.limiter.check(`${route.kind}:${route.target.toLowerCase()}`);
  if (!cd.allowed) {
    const retry = Math.max(1, Math.ceil((cd.resetMs || COOLDOWN_MS) / 1000));
    return NextResponse.json({ ok: false, code: "target_cooldown", retryAfterSeconds: retry }, { status: 429, headers: { ...NO_STORE, "Retry-After": String(retry) } });
  }
  const ipHash = crypto.createHash("sha256").update(clientIp(req)).digest("hex").slice(0, 16);
  const url = `https://github.com/${route.target}`;
  const eventId = `grade-rescan:${route.kind}:${crypto.randomBytes(16).toString("hex")}`;
  try {
    const out = await enqueueScan({
      eventId, repository: route.target, sha: "HEAD", host: "api", triggeredBy: `grade-rescan:${ipHash}`,
      metadata: { url, requestKind: "grade-rescan", targetKind: route.kind, tier: "quick", trust: TRUST.UNTRUSTED, explicitlyRequested: true }, sql,
    });
    if (out.notChecked || out.duplicate || out.id == null) return NextResponse.json({ ok: false, code: "not_enqueued" }, { status: 503, headers: NO_STORE });
    return NextResponse.json({ ok: true, state: "queued", eventId, kind: route.kind, target: route.target, trust: TRUST.UNTRUSTED }, { status: 202, headers: NO_STORE });
  } catch (err) {
    console.error("[api/grade/rescan] GRADE_RESCAN_FAILED:", err instanceof Error ? err.message : "enqueue_error");
    return NextResponse.json({ ok: false, code: "queue_unavailable" }, { status: 503, headers: NO_STORE });
  }
}
