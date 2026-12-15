/** GET /api/grade/og (GT-D.8, D-AN) — dark behind GATETEST_GRADE_PAGES_ENABLED. */
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { escapeXml } from "@/app/lib/badge-svg";
type GradeLookup = { kind: string; model?: Record<string, unknown>; guard?: { eligible: boolean; canShowPassingGrade: boolean } };
const { gradePagesEnabled: isGradePagesEnabled, resolveGradePage } = require("@/app/lib/grade-page") as {
  gradePagesEnabled: (e?: Record<string, string | undefined>) => boolean;
  resolveGradePage: (p: { owner: string; repo: string; env?: Record<string, string | undefined>; getSql: () => unknown }) => Promise<GradeLookup>;
};
const { ALLOWED_KINDS, parsePublicGradeRoute, resolveSiteGradePage } = require("@/app/lib/grade-page-site") as {
  ALLOWED_KINDS: { REPO: "repo"; SITE: "site" };
  parsePublicGradeRoute: (p: string) => { ok: false } | { ok: true; kind: "repo"; owner: string; repo: string; target: string } | { ok: true; kind: "site"; domain: string; target: string };
  resolveSiteGradePage: (p: { domain: string; env?: Record<string, string | undefined>; getSql: () => unknown; isEnabled: (e?: Record<string, string | undefined>) => boolean }) => Promise<GradeLookup>;
};
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MISS = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow" };
const SAFE_SVG_COLORS = new Set(["seagreen", "teal", "goldenrod", "darkorange", "crimson", "dimgray"]);
const SAFE_HEX_RE = /^#[0-9a-f]{6}$/i;
const GRADE_RING: Record<string, string> = { A: "seagreen", B: "teal", C: "goldenrod", D: "darkorange", F: "crimson" };
const SVG_CSP = "default-src 'none'; sandbox";

// auth-public — dark behind GATETEST_GRADE_PAGES_ENABLED; serves XML-escaped SVG OG cards for verified public grade pages only.
export async function GET(req: NextRequest) {
  if (!isGradePagesEnabled(process.env)) return NextResponse.json({ ok: false, code: "not_found" }, { status: 404, headers: MISS });
  const sp = new URL(req.url).searchParams;
  const kind = sp.get("kind");
  const route = kind === ALLOWED_KINDS.REPO
    ? parsePublicGradeRoute(`/r/${sp.get("owner") || ""}/${sp.get("repo") || ""}`)
    : kind === ALLOWED_KINDS.SITE ? parsePublicGradeRoute(`/site/${sp.get("domain") || ""}`) : { ok: false as const };
  if (!route.ok) return NextResponse.json({ ok: false, code: "not_found" }, { status: 404, headers: MISS });
  const found = route.kind === ALLOWED_KINDS.REPO
    ? await resolveGradePage({ owner: route.owner, repo: route.repo, env: process.env, getSql: getDb })
    : await resolveSiteGradePage({ domain: route.domain, env: process.env, getSql: getDb, isEnabled: isGradePagesEnabled });
  if (found.kind !== "page" || !found.guard?.eligible || !found.model) {
    return NextResponse.json({ ok: false, code: "not_found" }, { status: 404, headers: MISS });
  }
  const m = found.model;
  const verified = Boolean(m.grade && found.guard.canShowPassingGrade);
  const target = escapeXml(String(m.repository || m.domain || route.target).slice(0, 80));
  const grade = escapeXml(verified ? String(m.grade) : "NOT CHECKED");
  const safeColor = typeof m.gradeColor === "string" && (SAFE_SVG_COLORS.has(m.gradeColor) || SAFE_HEX_RE.test(m.gradeColor)) ? m.gradeColor : null;
  const ring = verified ? (safeColor || (m.gradeColor == null ? GRADE_RING[String(m.grade).charAt(0).toUpperCase()] : null) || "dimgray") : "dimgray";
  const sub = escapeXml(verified ? (typeof m.score === "number" ? `Score ${m.score}/100 · Untrusted scan` : "Untrusted scan") : "NOT CHECKED · Incomplete or unverified scan");
  const meta = escapeXml(`Scanned ${typeof m.scannedAt === "string" ? m.scannedAt.slice(0, 10) : "date not recorded"} · ${Number(m.modulesChecked || 0)}/${Number(m.modulesTotal || 0)} modules`);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" role="img" aria-label="GateTest ${target}: ${grade}"><rect width="1200" height="630" fill="midnightblue"/><rect x="48" y="48" width="1104" height="534" rx="24" fill="darkslategray" stroke="slategray" stroke-width="2"/><text x="96" y="132" fill="lightgray" font-family="system-ui,sans-serif" font-size="26" font-weight="600">GateTest · Public Grade</text><text x="96" y="218" fill="white" font-family="system-ui,sans-serif" font-size="52" font-weight="700">${target}</text><circle cx="200" cy="390" r="96" fill="midnightblue" stroke="${ring}" stroke-width="14"/><text x="200" y="${verified ? "412" : "400"}" text-anchor="middle" fill="white" font-family="system-ui,sans-serif" font-size="${verified ? "76" : "24"}" font-weight="700">${grade}</text><text x="348" y="378" fill="white" font-family="system-ui,sans-serif" font-size="32" font-weight="600">${sub}</text><text x="348" y="430" fill="lightgray" font-family="system-ui,sans-serif" font-size="24">${meta}</text></svg>`;
  return new NextResponse(svg, { status: 200, headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": SVG_CSP } });
}
