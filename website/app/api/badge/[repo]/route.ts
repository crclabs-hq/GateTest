/**
 * Quality Badge API — embeddable SVG badge for README files.
 *
 * GET /api/badge?repo=owner/name
 * GET /api/badge?repo=owner/name&style=flat
 *
 * Returns an SVG badge showing the latest scan grade (A+ to F).
 * Designed to be embedded in GitHub READMEs:
 *   ![GateTest](https://gatetest.io/api/badge?repo=crclabs-hq/GateTest)
 *
 * Uses the scan database to look up the latest completed scan for the repo.
 * If no scan exists, returns a "not scanned" badge.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "../../../lib/db";
import { scoreToGrade } from "../../../lib/badge-svg";
// A saved free scan (lib/scan-claim.js) is never an account scan: it moves no
// badge and no public count. One definition of its tier, passed as a value.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { FREE_TIER } = require("@/app/lib/scan-claim") as { FREE_TIER: string };
// Public repositories only (Craig 2026-11-21): see the gate in GET.
const { isPublicRepo, repoUrlIsRepo } = require("@/app/lib/scan-history-store.js") as {
  isPublicRepo: (sql: unknown, owner: string, repo: string) => Promise<boolean>;
  repoUrlIsRepo: (repoUrl: unknown, owner: string, repo: string) => boolean;
};
// A scan with no stored score was cut short, ran a fallback subset or was
// report-only (GT-F.15): the badge says so, never a letter.
const { ungradedBadgeText, storedGradeWithheldOf } = require("@/app/lib/gate-verdict") as {
  ungradedBadgeText: () => string;
  storedGradeWithheldOf: (row: { score: number | null; results: unknown }) => string | null;
};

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

  let score: number | null = null;
  let ungraded = false;
  try {
    const sql = getDb();
    // TODO(host-parity): these badges serve github.com repositories only, so a public Merjax repository gets no
    // badge. The gate (isPublicRepo) already takes a host, but a Merjax push scan records no visibility (the Signal
    // Bus sends push.received only, with no repository-visibility field, and no visibility-change event), so every
    // Merjax row is stored private and the gate would never open. Add Merjax here once the host states visibility.
    // `scans` records no visibility, so the repository's latest scan_history row (the host's own signed
    // statement) decides. Private, unknown, unscanned and a repo not named owner/name all fall through to the
    // one "not scanned" badge below: it cannot tell a reader that a private scan exists.
    const parts = repo.split("/");
    const named = parts.length === 2 && parts[0] !== "" && parts[1] !== "" && /^[A-Za-z0-9_.-]+$/.test(parts[0]) && /^[A-Za-z0-9_.-]+$/.test(parts[1]);
    if (named && (await isPublicRepo(sql, parts[0], parts[1]))) {
      // Candidates by a loose pre-filter, then the EXACT repository under the one repo identity (a private
      // `xowner/name` ends in `owner/name` and must never supply its grade).
      const candidates = await sql`
        SELECT repo_url, score, results FROM scans
        WHERE repo_url ILIKE ${"%" + repo + "%"}
          AND status = 'completed'
          AND tier <> ${FREE_TIER}
        ORDER BY created_at DESC
        LIMIT 50
      `;
      const rows = (candidates as Array<{ repo_url: unknown; score: number | null; results: unknown }>).filter((r) => repoUrlIsRepo(r.repo_url, parts[0], parts[1])).slice(0, 1);
      if (rows.length > 0) {
        score = (rows[0].score as number | null) ?? null;
        // A row stored before GT-F.15 kept the number of a cut scan: judged by
        // what the row stores (GT-F.84), never by the number alone.
        ungraded = storedGradeWithheldOf({ score, results: rows[0].results }) !== null;
      }
    }
  } catch {
    // error-ok — DB not available — show "not scanned"
  }

  let svg: string;
  if (score !== null && !ungraded) {
    const grade = scoreToGrade(score);
    svg = renderBadge("GateTest", `${grade.letter} (${score})`, grade.color, grade.bgColor);
  } else {
    // No score: either never scanned, or the latest scan was cut short / ran a
    // fallback subset / was report-only — "partial / not checked", never a letter.
    svg = renderBadge("GateTest", ungraded ? ungradedBadgeText() : "not scanned", "#fff", "#999");
  }

  return new NextResponse(svg, {
    headers: {
      "Content-Type": "image/svg+xml",
      "Cache-Control": "public, max-age=60, s-maxage=60",
    },
  });
}
