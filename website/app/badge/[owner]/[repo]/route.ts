/**
 * Embeddable Quality Badge: GET /badge/:owner/:repo[.svg]
 *
 * ![GateTest](https://gatetest.io/badge/facebook/react)
 *
 *   [GateTest] [B] [4 issues · 3d ago] [flake N%]
 *
 * Owner and repo come from the URL path. No account scan on record, a private or unknown repository, or a
 * database error: one neutral "needs account scan" badge, never an error image. A saved free scan produces no
 * badge (issue #651: it is stored nowhere server-side). The `flake N%` segment shows only when the scan record
 * carries a flaky-test ledger; `flake not measured` otherwise. Cached 60 s. The query and the visibility gate
 * live in lib/badge-verdict.js (GT-C.26).
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { loadPublicScanRow, verdictOfRow } = require("@/app/lib/badge-verdict.js") as {
  verdictOfRow: (row: unknown) => { state: string; text: string; sentence: string };
  loadPublicScanRow: (sql: unknown, owner: string, repo: string) => Promise<{ isPublic: boolean; row: ScanRow | null }>;
};
interface ScanRow { score: number | null; results: Array<{ issues?: number }> | null; completed_at: string | null }
import { scoreToGrade, renderBadge, relativeTimeShort } from "@/app/lib/badge-svg";
import { siteUrl } from "@/app/lib/site-url";
import { flakeSegment } from "@/app/lib/flake-badge";
// A cut / fallback / report-only scan: "partial / not checked", never a letter (GT-F.15, GT-F.84).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ungradedBadgeText, storedGradeWithheldOf } = require("@/app/lib/gate-verdict") as {
  ungradedBadgeText: () => string;
  storedGradeWithheldOf: (row: { score: number | null; results: unknown }) => string | null;
};

export const dynamic = "force-dynamic";

// Fixed neutrals (tests/no-hardcoded-color-literals.test.js only ratchets down).
const GREY = "#9ca3af";
const SLATE = "#374151";

function greyBadge(text: string, ariaLabel: string): string {
  return renderBadge([{ text: "GateTest", bg: "#555" }, { text, bg: GREY }], ariaLabel);
}

function needsAccountScanBadge(owner: string, repo: string): string {
  return greyBadge(
    "needs account scan",
    `GateTest: ${owner}/${repo} has no account scan on record — a free scan at ` +
      `${siteUrl('/playground')} does not appear on a badge; run an account scan for one`
  );
}

// TODO(host-parity): github.com repositories only; a Merjax push scan records no visibility, so its gate never opens.
export async function GET(_req: NextRequest, context: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner: rawOwner, repo: rawRepo } = await context.params;
  // An empty segment fails the name check in loadPublicScanRow and takes the same neutral badge.
  const owner = decodeURIComponent(rawOwner || "") || "?";
  const repo = decodeURIComponent((rawRepo || "").replace(/\.svg$/i, "")) || "?";
  const headers = { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=60, s-maxage=60" };

  try {
    // Public repositories only (Craig 2026-11-21): private, unknown and unscanned all take the one
    // "needs account scan" badge, so it cannot tell a reader a private scan exists.
    const { row: scan } = await loadPublicScanRow(getDb(), owner, repo);
    if (!scan) return new NextResponse(needsAccountScanBadge(owner, repo), { headers });

    const flake = flakeSegment(scan.results);
    const scannedText = scan.completed_at ? relativeTimeShort(scan.completed_at) : "recently";

    // No score, a legacy cut row, or a scan older than the stale window (GT-C.26): NOT CHECKED, never a letter.
    const verdict = verdictOfRow(scan);
    if (verdict.state === "not_checked" || scan.score === null || scan.score === undefined || storedGradeWithheldOf(scan) !== null) {
      const ungraded = verdict.state === "not_checked" ? verdict.text : ungradedBadgeText();
      const aria = `GateTest: ${owner}/${repo} latest scan (${scannedText}) is ${ungraded} — no grade is given for a scan that did not check everything — ${siteUrl()}`;
      return new NextResponse(greyBadge(ungraded, aria), { headers });
    }

    const grade = scoreToGrade(scan.score);
    const modules = Array.isArray(scan.results) ? scan.results : [];
    const issueCount = modules.reduce((sum, m) => sum + (m.issues || 0), 0);
    const issuesText = `${issueCount} issue${issueCount !== 1 ? "s" : ""} · ${scannedText}`;

    const aria = `GateTest: ${owner}/${repo} scored ${grade.letter} (${scan.score}/100), ${issuesText}, ${flake.text} — ${siteUrl()}`;
    const segments = [
      { text: "GateTest", bg: "#555" },
      { text: grade.letter, bg: grade.bgColor, fg: grade.color },
      { text: issuesText, bg: SLATE },
      { text: flake.text, bg: flake.measured ? SLATE : GREY },
    ];
    return new NextResponse(renderBadge(segments, aria), { headers });
  } catch {
    // DB unavailable: the same honest fallback as no scan on record, never a broken image.
    return new NextResponse(needsAccountScanBadge(owner, repo), { headers });
  }
}
