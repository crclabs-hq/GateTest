/**
 * Embeddable Quality Badge — GET /badge/:owner/:repo[.svg]
 *
 * ![GateTest](https://gatetest.io/badge/facebook/react)
 *
 * Shows the repo's most recent completed scan as one glance:
 *   [GateTest] [B] [4 issues · 3d ago]
 *
 * Distinct from the pre-existing api/badge/route.ts (generic status/
 * modules badges, no per-repo lookup) and api/badge/[repo]/route.ts
 * (reads `repo` from a QUERY PARAM despite its [repo] folder name — the
 * dynamic segment was never actually wired to params, so
 * /api/badge/anything?repo=... worked but /api/badge/owner/repo alone did
 * not). This route is the real, correctly-wired path-based version: owner
 * and repo both come from the URL path, matching the shields.io/GitHub
 * Actions badge convention every other badge on the internet already
 * follows.
 *
 * No scan on record → a neutral grey badge, never an error (a broken badge
 * image in someone's README is worse than an honest gap — same "false
 * positive is worse than a missed issue" spirit as the rest of this
 * session's false-positive-elimination work).
 *
 * issue #651 (N2 partial, Tallrig re-walk 2 on #647): this used to claim
 * the repo had never been scanned, even for one the free scan at
 * /playground had just graded a minute earlier. That reads as the badge
 * (and by extension GateTest) being broken. The honest fix is NOT reading
 * the free scan's grade — playground scans have nowhere server-side to
 * read it from: the share/permalink `?s=` mechanism in playground/page.tsx
 * encodes the whole result into the URL client-side (base64 JSON, see
 * encodeShareData there), and neither playground/scan/route.ts nor its
 * /stream sibling writes a row to `scans` or anywhere else — there is no
 * free-scan store this route could read even if it wanted to. So the badge
 * copy says what is actually true: a free scan doesn't produce a badge,
 * and getting one needs an account scan.
 *
 * Launch move 6: a fourth segment, `flake N%`, when the scan record carries a
 * flaky-test ledger (the engine ran the repo's tests and measured which flip —
 * src/core/flaky-ledger.js, read through app/lib/flake-badge.js), and
 * `flake not measured` when it does not. Never `flake 0%` for a repo whose
 * tests were never run: hosted scans do not run a customer's test suite, so a
 * repo only gets a number once a CI run has reported a ledger for it.
 *
 * Cached 5 minutes (CDN + browser) — badges render on every README page
 * view; no need to hit the DB more than that.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isPublicRepo, repoUrlIsRepo } = require("@/app/lib/scan-history-store.js") as {
  isPublicRepo: (sql: unknown, owner: string, repo: string) => Promise<boolean>;
  repoUrlIsRepo: (repoUrl: unknown, owner: string, repo: string) => boolean;
};
import { scoreToGrade, renderBadge, relativeTimeShort } from "@/app/lib/badge-svg";
import { siteUrl } from "@/app/lib/site-url";
import { flakeSegment } from "@/app/lib/flake-badge";
// A saved free scan (lib/scan-claim.js) is never an account scan: it moves no
// badge and no public count. One definition of its tier, passed as a value.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { FREE_TIER } = require("@/app/lib/scan-claim") as { FREE_TIER: string };
// A cut / fallback / report-only scan stores no score (GT-F.15, scoreForStorage):
// the badge says "partial / not checked" for it, never a letter. The words are
// the engine's own, from gate-verdict.js.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ungradedBadgeText, storedGradeWithheldOf } = require("@/app/lib/gate-verdict") as {
  ungradedBadgeText: () => string;
  storedGradeWithheldOf: (row: { score: number | null; results: unknown }) => string | null;
};

export const dynamic = "force-dynamic";

// The badge's fixed neutrals, spelled once (tests/no-hardcoded-color-literals.test.js
// pins how many literals this file may carry — it may only go down).
const GREY = "#9ca3af";
const SLATE = "#374151";

// The two-segment grey badge: "GateTest | <words>" with no grade colour.
function greyBadge(text: string, ariaLabel: string): string {
  return renderBadge(
    [
      { text: "GateTest", bg: "#555" },
      { text, bg: GREY },
    ],
    ariaLabel
  );
}

function needsAccountScanBadge(owner: string, repo: string): string {
  return greyBadge(
    "needs account scan",
    `GateTest: ${owner}/${repo} has no account scan on record — a free scan at ` +
      `${siteUrl('/playground')} does not appear on a badge; run an account scan for one`
  );
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ owner: string; repo: string }> }
) {
  const { owner: rawOwner, repo: rawRepo } = await context.params;
  const owner = decodeURIComponent(rawOwner || "");
  const repo = decodeURIComponent((rawRepo || "").replace(/\.svg$/i, ""));

  const headers = {
    "Content-Type": "image/svg+xml",
    "Cache-Control": "public, max-age=60, s-maxage=60",
  };

  if (!owner || !repo) {
    return new NextResponse(needsAccountScanBadge(owner || "?", repo || "?"), { headers });
  }

  try {
    const sql = getDb();
    // TODO(host-parity): these badges serve github.com repositories only, so a public Merjax repository gets no
    // badge. The gate (isPublicRepo) already takes a host, but a Merjax push scan records no visibility (the Signal
    // Bus sends push.received only, with no repository-visibility field, and no visibility-change event), so every
    // Merjax row is stored private and the gate would never open. Add Merjax here once the host states visibility.
    // Public repositories only (Craig 2026-11-21). `scans` records no visibility, so the repository's latest
    // scan_history row (host-stated visibility) decides; private, unknown and unscanned all take the one
    // "needs account scan" badge below, so the badge cannot tell a reader a private scan exists.
    const named = /^[A-Za-z0-9_.-]+$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(repo);
    if (!named || !(await isPublicRepo(sql, owner, repo))) {
      return new NextResponse(needsAccountScanBadge(owner, repo), { headers });
    }
    // Candidates by a loose pre-filter, then the EXACT repository under the one repo identity: the gate above
    // judged github.com/owner/repo, so the scan read is that repository and no other (a private `xowner/name`
    // ends in `owner/name` and must never supply its grade).
    const candidates = await sql`
      SELECT repo_url, score, results, completed_at
      FROM scans
      WHERE repo_url ILIKE ${"%" + owner + "/" + repo + "%"}
        AND status = 'completed'
        AND tier <> ${FREE_TIER}
      ORDER BY completed_at DESC NULLS LAST, created_at DESC
      LIMIT 50
    `;
    const rows = (candidates as Array<{ repo_url: unknown; score: number | null; results: Array<{ issues?: number }> | null; completed_at: string | null }>).filter((r) => repoUrlIsRepo(r.repo_url, owner, repo)).slice(0, 1);

    if (rows.length === 0) {
      return new NextResponse(needsAccountScanBadge(owner, repo), { headers });
    }

    const scan = rows[0] as { score: number | null; results: Array<{ issues?: number }> | null; completed_at: string | null };
    const flake = flakeSegment(scan.results);
    const scannedText = scan.completed_at ? relativeTimeShort(scan.completed_at) : "recently";

    // The latest scan has no score: it was cut short, ran a fallback subset or
    // was report-only. Say so — never a letter, and never an older scan's grade.
    // `storedGradeWithheldOf` reads the row, not just the number: a scan stored
    // before GT-F.15 kept a score for a cut run (GT-F.84).
    if (scan.score === null || scan.score === undefined || storedGradeWithheldOf(scan) !== null) {
      const ungraded = ungradedBadgeText();
      return new NextResponse(
        greyBadge(
          ungraded,
          `GateTest: ${owner}/${repo} latest scan (${scannedText}) is ${ungraded} — no grade is given for a scan that did not check everything — ${siteUrl()}`
        ),
        { headers }
      );
    }

    const grade = scoreToGrade(scan.score);
    const modules = Array.isArray(scan.results) ? scan.results : [];
    const issueCount = modules.reduce((sum, m) => sum + (m.issues || 0), 0);
    const issuesText = `${issueCount} issue${issueCount !== 1 ? "s" : ""} · ${scannedText}`;

    const svg = renderBadge(
      [
        { text: "GateTest", bg: "#555" },
        { text: grade.letter, bg: grade.bgColor, fg: grade.color },
        { text: issuesText, bg: SLATE },
        { text: flake.text, bg: flake.measured ? SLATE : GREY },
      ],
      `GateTest: ${owner}/${repo} scored ${grade.letter} (${scan.score}/100), ${issuesText}, ${flake.text} — ${siteUrl()}`
    );

    return new NextResponse(svg, { headers });
  } catch {
    // DB unavailable (DATABASE_URL unset, connection error, etc.) — same
    // honest fallback as "no scan on record", never a broken image.
    return new NextResponse(needsAccountScanBadge(owner, repo), { headers });
  }
}
