/**
 * Badge API — Generates SVG shield badges for README files.
 *
 * DECORATIVE ONLY. This endpoint has no access to scan results and must never
 * render a verdict — see the `status` branch below for what that cost.
 *
 * For a real, verifiable badge use the database-backed route, which reads the
 * latest completed scan for the repo:
 *
 *   /api/badge/{owner}/{repo}     → actual grade (A+..F), or "not scanned"
 *
 * This route:
 *   GET /api/badge?modules=120          → "GateTest | 120 modules" badge
 *   GET /api/badge                      → default "GateTest | quality gate"
 *   GET /api/badge?status=anything      → grey "unverified" (NOT the caller's
 *                                         string, and never green)
 *
 * Returns SVG with Cache-Control headers for CDN caching.
 */

import { NextRequest, NextResponse } from "next/server";
import { escapeXml } from "../../lib/badge-svg";

const COLORS: Record<string, string> = {
  passing: "#22c55e",
  failing: "#ef4444",
  scanning: "#eab308",
  blocked: "#ef4444",
  default: "#10b981",
};

function generateBadge(rawLabel: string, rawMessage: string, color: string): string {
  const label = escapeXml(rawLabel.slice(0, 100));
  const message = escapeXml(rawMessage.slice(0, 100));
  const labelWidth = label.length * 6.8 + 12;
  const messageWidth = message.length * 6.8 + 12;
  const totalWidth = labelWidth + messageWidth;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${label}: ${message}">
  <title>${label}: ${message}</title>
  <linearGradient id="s" x2="0" y2="100%">
    <stop offset="0" stop-color="#bbb" stop-opacity=".1"/>
    <stop offset="1" stop-opacity=".1"/>
  </linearGradient>
  <clipPath id="r">
    <rect width="${totalWidth}" height="20" rx="3" fill="#fff"/>
  </clipPath>
  <g clip-path="url(#r)">
    <rect width="${labelWidth}" height="20" fill="#555"/>
    <rect x="${labelWidth}" width="${messageWidth}" height="20" fill="${color}"/>
    <rect width="${totalWidth}" height="20" fill="url(#s)"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="11">
    <text aria-hidden="true" x="${labelWidth / 2}" y="15" fill="#010101" fill-opacity=".3">${label}</text>
    <text x="${labelWidth / 2}" y="14">${label}</text>
    <text aria-hidden="true" x="${labelWidth + messageWidth / 2}" y="15" fill="#010101" fill-opacity=".3">${message}</text>
    <text x="${labelWidth + messageWidth / 2}" y="14">${message}</text>
  </g>
</svg>`;
}

export async function GET(req: NextRequest) {
  // `?repo=owner/name` was advertised on /badge as "shows your grade" while
  // this handler never read it — every README that pasted it got the
  // generic "quality gate" badge (found 2026-09-05). The graded badge lives
  // at /badge/{owner}/{repo}.svg; send the pasted URL there so it starts
  // telling the truth without anyone editing a README we cannot reach.
  const repoParam = req.nextUrl.searchParams.get("repo");
  if (repoParam && /^[\w.-]+\/[\w.-]+$/.test(repoParam)) {
    const [owner, name] = repoParam.split("/");
    return NextResponse.redirect(new URL(`/badge/${owner}/${name}.svg`, req.nextUrl.origin), {
      status: 307,
      headers: { "Cache-Control": "public, max-age=300, s-maxage=300" },
    });
  }
  const status = req.nextUrl.searchParams.get("status");
  const modules = req.nextUrl.searchParams.get("modules");
  const label = req.nextUrl.searchParams.get("label") || "GateTest";

  let message: string;
  let color: string;

  if (status) {
    // ── A caller-supplied status is NOT a scan result ────────────────────
    //
    // This branch used to do `message = status; color = COLORS[status]`, so
    // GET /api/badge?status=passing rendered a green "GateTest | passing"
    // shield — from a query string, with no repo, no lookup and no scan.
    // Anyone could paste that URL into any README and display GateTest's
    // certification of code GateTest had never seen. `label` is caller-supplied
    // too, so the same URL could mint "AnyProduct | passing" in our colours,
    // served from our own domain.
    //
    // The badge IS the product's trust signal. A forgeable one is worse than
    // none, because it launders an unverified claim through our brand.
    //
    // Verified live 2026-08-11. The real, database-backed badge already exists
    // at /api/badge/{owner}/{repo} — it reads the latest completed scan and
    // renders the actual grade, or "not scanned" when there is none. That is
    // the endpoint a README should use.
    //
    // Kept rendering an SVG rather than 4xx-ing so existing READMEs do not show
    // a broken image — but it now says exactly what it knows, which is nothing.
    message = "unverified";
    color = "#6b7280"; // grey — never the green of a real pass
  } else if (modules) {
    message = `${modules} modules`;
    color = COLORS.default;
  } else {
    message = "quality gate";
    color = COLORS.default;
  }

  const svg = generateBadge(label, message, color);

  return new NextResponse(svg, {
    headers: {
      "Content-Type": "image/svg+xml",
      "Cache-Control": "public, max-age=300, s-maxage=300",
    },
  });
}
