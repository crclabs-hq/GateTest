/**
 * Embeddable status endpoint (GT-C.26): GET /api/badge/verdict/{owner}/{repo}[.svg]
 *
 * JSON verdict, or the SVG badge with the same words. States: passed | blocked | advisory | not_checked |
 * not_public. A private, unknown or unscanned repository answers `not_public` with no score and no findings.
 * The decision is lib/badge-verdict.js; the one `sentence` is an authored constant, never a module's own text.
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { renderBadge } from "@/app/lib/badge-svg";
import { siteUrl } from "@/app/lib/site-url";
const { badgeSnippets } = require("@/app/lib/badge-snippet.js") as { badgeSnippets: (o: string, r: string) => unknown };
const { loadBadgeVerdict, notPublicVerdict, BADGE_STALE_DAYS, LABEL_BG } = require("@/app/lib/badge-verdict.js") as {
  loadBadgeVerdict: (sql: unknown, owner: string, repo: string) => Promise<Verdict>;
  notPublicVerdict: () => Verdict;
  BADGE_STALE_DAYS: number;
  LABEL_BG: string;
};

interface Verdict {
  state: string; text: string; bg: string; sentence: string; scannedAt?: string | null;
  score?: number; modules?: number; failedModules?: number; issues?: number;
}

export const dynamic = "force-dynamic";

const CACHE = { "Cache-Control": "public, max-age=60, s-maxage=60" };

export async function GET(_req: NextRequest, context: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner: rawOwner, repo: rawRepo } = await context.params;
  const owner = decodeURIComponent(rawOwner || "");
  const repo = decodeURIComponent((rawRepo || "").replace(/\.svg$/i, ""));
  // loadBadgeVerdict fails closed; a missing database throws in getDb(), which is also "no public verdict".
  let verdict: Verdict;
  try {
    verdict = await loadBadgeVerdict(getDb(), owner, repo);
  } catch { // error-ok: no database means no verdict, never a broken image
    verdict = notPublicVerdict();
  }

  if (/\.svg$/i.test(rawRepo || "")) {
    const aria = `GateTest: ${verdict.text} (${verdict.sentence}) — ${siteUrl()}`;
    const svg = renderBadge([{ text: "GateTest", bg: LABEL_BG }, { text: verdict.text, bg: verdict.bg }], aria);
    return new NextResponse(svg, { headers: { "Content-Type": "image/svg+xml", ...CACHE } });
  }

  // Visibility-gated: a repository without a public verdict gets none of the detail.
  const detail = verdict.state !== "not_public" ? {
    repo: `${owner}/${repo}`,
    embed: badgeSnippets(owner, repo),
    scannedAt: verdict.scannedAt ?? null,
    ...(verdict.score !== undefined
      ? { score: verdict.score, modules: verdict.modules, failedModules: verdict.failedModules, issues: verdict.issues }
      : {}),
  } : {};
  const body = { state: verdict.state, label: verdict.text, sentence: verdict.sentence, staleAfterDays: BADGE_STALE_DAYS, ...detail };
  return NextResponse.json(body, { headers: CACHE });
}
