/**
 * Embeddable status endpoint (GT-C.26).
 *
 *   GET /api/badge/verdict/{owner}/{repo}        -> JSON verdict
 *   GET /api/badge/verdict/{owner}/{repo}.svg    -> SVG badge, same verdict
 *
 * States: passed | blocked | advisory | not_checked | not_public. Every state has
 * its own words. A private, unknown or unscanned repository answers `not_public`
 * with no score and no findings; a verdict older than the documented window is
 * `not_checked`. One decision, in lib/badge-verdict.js.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { renderBadge } from "@/app/lib/badge-svg";
import { siteUrl } from "@/app/lib/site-url";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { badgeSnippets } = require("@/app/lib/badge-snippet.js") as {
  badgeSnippets: (owner: string, repo: string) => { markdown: string; html: string; iframe: string } | null;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { loadBadgeVerdict, notPublicVerdict, BADGE_STALE_DAYS, LABEL_BG } = require("@/app/lib/badge-verdict.js") as {
  loadBadgeVerdict: (sql: unknown, owner: string, repo: string) => Promise<Verdict>;
  notPublicVerdict: () => Verdict;
  BADGE_STALE_DAYS: number;
  LABEL_BG: string;
};

interface Verdict {
  state: string;
  text: string;
  bg: string;
  reason: string;
  scannedAt?: string | null;
  score?: number;
  modules?: number;
  failedModules?: number;
  issues?: number;
}

export const dynamic = "force-dynamic";

const CACHE = "public, max-age=60, s-maxage=60";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ owner: string; repo: string }> }
) {
  const { owner: rawOwner, repo: rawRepo } = await context.params;
  const owner = decodeURIComponent(rawOwner || "");
  const wantsSvg = /\.svg$/i.test(rawRepo || "");
  const repo = decodeURIComponent((rawRepo || "").replace(/\.svg$/i, ""));

  let verdict: Verdict;
  try {
    verdict = await loadBadgeVerdict(getDb(), owner, repo);
  } catch {
    // error-ok: no database means no verdict, never a broken image
    verdict = notPublicVerdict();
  }

  if (wantsSvg) {
    const svg = renderBadge(
      [
        { text: "GateTest", bg: LABEL_BG },
        { text: verdict.text, bg: verdict.bg },
      ],
      `GateTest: ${verdict.text} (${verdict.reason}) — ${siteUrl()}`
    );
    return new NextResponse(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": CACHE } });
  }

  const isPublic = verdict.state !== "not_public";
  const body = {
    state: verdict.state,
    label: verdict.text,
    reason: verdict.reason,
    staleAfterDays: BADGE_STALE_DAYS,
    // Visibility-gated: a repository without a public verdict gets none of these.
    ...(isPublic
      ? {
          repo: `${owner}/${repo}`,
          embed: badgeSnippets(owner, repo),
          scannedAt: verdict.scannedAt ?? null,
          ...(verdict.score !== undefined
            ? { score: verdict.score, modules: verdict.modules, failedModules: verdict.failedModules, issues: verdict.issues }
            : {}),
        }
      : {}),
  };
  return NextResponse.json(body, { headers: { "Cache-Control": CACHE } });
}
