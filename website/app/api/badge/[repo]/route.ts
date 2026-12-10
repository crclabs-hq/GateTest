/**
 * Quality Badge API — embeddable SVG badge for README files.
 *
 * GET /api/badge/{owner/name}?repo=owner/name
 *
 * Shows the latest verdict, with its own words per state: passed, blocked,
 * advisory, NOT CHECKED (no, incomplete or stale scan) or not public. The
 * decision lives in lib/badge-verdict.js (GT-C.26); this route only draws it.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "../../../lib/db";
import { scoreToGrade } from "../../../lib/badge-svg";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { loadBadgeVerdict, notPublicVerdict } = require("@/app/lib/badge-verdict.js") as {
  loadBadgeVerdict: (sql: unknown, owner: string, repo: string) => Promise<BadgeVerdict>;
  notPublicVerdict: () => BadgeVerdict;
};
interface BadgeVerdict { state: string; text: string; bg: string; score?: number }

export const dynamic = "force-dynamic";

function renderBadge(label: string, value: string, valueColor: string, valueBg: string): string {
  const labelWidth = label.length * 6.8 + 12;
  const valueWidth = value.length * 7.5 + 14;
  const totalWidth = labelWidth + valueWidth;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${label}: ${value}">
  <title>${label}: ${value}</title>
  <linearGradient id="s" x2="0" y2="100%">
    <stop offset="0" stop-color="#bbb" stop-opacity=".1"/>
    <stop offset="1" stop-opacity=".1"/>
  </linearGradient>
  <clipPath id="r"><rect width="${totalWidth}" height="20" rx="3" fill="#fff"/></clipPath>
  <g clip-path="url(#r)">
    <rect width="${labelWidth}" height="20" fill="#555"/>
    <rect x="${labelWidth}" width="${valueWidth}" height="20" fill="${valueBg}"/>
    <rect width="${totalWidth}" height="20" fill="url(#s)"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="11">
    <text aria-hidden="true" x="${labelWidth / 2}" y="15" fill="#010101" fill-opacity=".3">${label}</text>
    <text x="${labelWidth / 2}" y="14" fill="#fff">${label}</text>
    <text aria-hidden="true" x="${labelWidth + valueWidth / 2}" y="15" fill="#010101" fill-opacity=".3">${value}</text>
    <text x="${labelWidth + valueWidth / 2}" y="14" fill="${valueColor}">${value}</text>
  </g>
</svg>`;
}

// TODO(host-parity): these badges serve github.com repositories only, so a public Merjax repository gets no
// badge. The gate (isPublicRepo) already takes a host, but a Merjax push scan records no visibility (the Signal
// Bus sends push.received only, with no repository-visibility field, and no visibility-change event), so every
// Merjax row is stored private and the gate would never open. Add Merjax here once the host states visibility.
export async function GET(req: NextRequest) {
  const repo = req.nextUrl.searchParams.get("repo") || "";

  if (!repo) {
    const svg = renderBadge("GateTest", "no repo", "#fff", "#999");
    return new NextResponse(svg, {
      headers: {
        "Content-Type": "image/svg+xml",
        "Cache-Control": "no-cache, no-store, must-revalidate",
      },
    });
  }

  // One decision for every public badge and status surface (GT-C.26): lib/badge-verdict.js.
  // Private, unknown, unscanned, incomplete and stale all get words of their own, never a letter.
  let verdict: BadgeVerdict;
  try {
    const parts = repo.split("/");
    verdict = parts.length === 2
      ? await loadBadgeVerdict(getDb(), parts[0], parts[1])
      : notPublicVerdict();
  } catch {
    // error-ok — DB not available: no public verdict, never a broken image
    verdict = notPublicVerdict();
  }

  const graded = verdict.score !== undefined && (verdict.state === "passed" || verdict.state === "advisory" || verdict.state === "blocked");
  const grade = graded ? scoreToGrade(verdict.score as number) : null;
  const value = grade ? `${verdict.text} ${grade.letter} (${verdict.score})` : verdict.text;
  const svg = renderBadge("GateTest", value, "#fff", verdict.bg);

  return new NextResponse(svg, {
    headers: {
      "Content-Type": "image/svg+xml",
      "Cache-Control": "public, max-age=60, s-maxage=60",
    },
  });
}
