/**
 * Badge API — Generates SVG shield badges for README files.
 *
 * DECORATIVE ONLY. This route has no access to scan results and must never
 * render a verdict — see the `status` branch below for why.
 *
 * The real, graded badge reads the latest completed scan for the repo:
 *
 *   /badge/{owner}/{repo}.svg   → actual grade, or a grey "not scanned"
 *
 * This route:
 *   GET /api/badge?repo=owner/name      → 307 to the graded badge above
 *   GET /api/badge?modules=42           → "GateTest | 42 modules" badge
 *   GET /api/badge                      → default "GateTest | quality gate"
 *   GET /api/badge?status=anything      → grey "unverified" — never the
 *                                         caller's string, never green
 *
 * Returns SVG with Cache-Control headers for CDN caching.
 */

import { NextRequest, NextResponse } from "next/server";
import { escapeXml } from "../../lib/badge-svg";
import { siteUrl } from "@/app/lib/site-url";

// The verdict colours (passing green, failing red, …) lived here too; with no
// scan behind this route there is no verdict to colour, so they are gone.
const DEFAULT_COLOR = "#10b981";

// Grey — never the green of a real pass. See the `status` branch in GET.
const UNVERIFIED_COLOR = "#6b7280";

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
    return NextResponse.redirect(siteUrl(`/badge/${owner}/${name}.svg`), {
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
    // A caller-supplied status is NOT a scan result. This branch used to do
    // `message = status; color = COLORS[status]`, so /api/badge?status=passing
    // rendered a green "GateTest | passing" shield from a query string alone —
    // no repo, no lookup, no scan. Anyone could paste it into any README and
    // show GateTest's certification of code GateTest had never seen, served
    // from our own domain. The badge is the product's trust signal; a
    // forgeable one launders an unverified claim through our brand.
    //
    // Still an SVG rather than a 4xx so existing READMEs don't show a broken
    // image — but it now says exactly what it knows, which is nothing. A real
    // verdict lives at /badge/{owner}/{repo}.svg.
    message = "unverified";
    color = UNVERIFIED_COLOR;
  } else if (modules && /^\d{1,4}$/.test(modules)) {
    // Digits only: `?modules=` must not become a second way to put arbitrary
    // words ("A+ grade", "passing") on a GateTest-branded badge.
    message = `${modules} modules`;
    color = DEFAULT_COLOR;
  } else {
    message = "quality gate";
    color = DEFAULT_COLOR;
  }

  const svg = generateBadge(label, message, color);

  return new NextResponse(svg, {
    headers: {
      "Content-Type": "image/svg+xml",
      "Cache-Control": "public, max-age=300, s-maxage=300",
    },
  });
}
