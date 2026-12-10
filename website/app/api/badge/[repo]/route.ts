/**
 * Quality Badge API: GET /api/badge/x?repo=owner/name. Draws the verdict of lib/badge-verdict.js (GT-C.26);
 * private, unknown and unscanned repositories are one neutral "not scanned" image (private-repos-private).
 */

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "../../../lib/db";
import { scoreToGrade, renderBadge } from "../../../lib/badge-svg";
const { loadBadgeVerdict, LABEL_BG } = require("@/app/lib/badge-verdict.js") as {
  loadBadgeVerdict: (sql: unknown, owner: string, repo: string) => Promise<BadgeVerdict>;
  LABEL_BG: string;
};
interface BadgeVerdict { state: string; text: string; bg: string; score?: number }

export const dynamic = "force-dynamic";

const NO_STORE = "no-cache, no-store, must-revalidate";
const GRADED = new Set(["passed", "advisory", "blocked"]);

function badge(text: string, bg: string, cache: string): NextResponse {
  return new NextResponse(renderBadge([{ text: "GateTest", bg: LABEL_BG }, { text, bg }], `GateTest: ${text}`), {
    headers: { "Content-Type": "image/svg+xml", "Cache-Control": cache },
  });
}

// TODO(host-parity): github.com repositories only; a Merjax push scan records no visibility, so its gate never opens.
export async function GET(req: NextRequest) {
  const repo = req.nextUrl.searchParams.get("repo") || "";
  if (!repo) return badge("no repo", "gray", NO_STORE);

  const parts = repo.split("/");
  let verdict: BadgeVerdict | null = null;
  try {
    if (parts.length === 2) verdict = await loadBadgeVerdict(getDb(), parts[0], parts[1]);
  } catch {
    // error-ok: no database means no verdict, never a broken image
  }

  const cache = "public, max-age=60, s-maxage=60";
  if (!verdict || verdict.state === "not_public") return badge("not scanned", "gray", cache);
  const grade = GRADED.has(verdict.state) && verdict.score !== undefined ? scoreToGrade(verdict.score) : null;
  return badge(grade ? `${verdict.text} ${grade.letter} (${verdict.score})` : verdict.text, verdict.bg, cache);
}
