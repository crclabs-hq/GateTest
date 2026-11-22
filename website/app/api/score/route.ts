/**
 * GateTest Score API
 *
 * GET /api/score?owner=acme&repo=payments-api
 * Returns the public GateTest score for a PUBLIC repo based on scan history (app/lib/public-score.ts, which holds
 * the score rules). A private repo, a repo whose visibility was never stated, and a repo never scanned all
 * answer identically ("No scans found"), for the JSON and for the badge.
 *
 * Score: 0-100 derived from the latest row in `scan_history`:
 *   - Issues found by the scan (−5 each, up to −50)
 *   - Share of modules that passed, over that run's real module count (+0-10)
 *   - Fix delivery (scan_fix / nuclear tier) → +5 bonus
 *   - Recent scan (within 7 days) → no penalty; older → −5/week
 *
 * The bonus was documented as +10 and has always been +5 in the code; the
 * deductions were documented as two terms and are now one, because the source
 * table records a single issue count. Both corrected here rather than left to
 * describe a version that never ran.
 *
 * Badge SVG also available: /api/score?owner=X&repo=Y&format=badge
 */

import { NextRequest, NextResponse } from "next/server";
import { dbLimiter } from "@/app/lib/db-rate-limit";
import { canonicalScanHost, SCAN_HOSTS } from "@/app/lib/scan-history-store";
import { publicScoreFor, noPublicScore } from "@/app/lib/public-score";

// Public and unauthenticated: a per-IP limit on the JSON stops a loop over repo names (existence is not told
// either way, see GET). The badge is exempt: README images are fetched through shared proxy IPs, where a 429
// would break the picture, and it is the same bytes for private, unknown and unscanned.
const _scoreLimiter = dbLimiter({ namespace: "score-public", preset: "publicApi", failMode: "open" });

// A badge is cached only briefly, so a repository that turns private stops showing within a minute.
const BADGE_CACHE = "public, max-age=60, s-maxage=60";
const NEUTRAL_BADGE_CACHE = "public, max-age=60, s-maxage=60";

function buildBadgeSvg(owner: string, repo: string, score: number, grade: string, color: string): string {
  const label = `${owner}/${repo}`;
  const value = `GateTest ${grade} (${score}/100)`;
  const labelW = label.length * 6 + 10;
  const valueW = value.length * 6.5 + 10;
  const totalW = labelW + valueW;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="20">
  <linearGradient id="s" x2="0" y2="100%">
    <stop offset="0" stop-color="#bbb" stop-opacity=".1"/>
    <stop offset="1" stop-opacity=".1"/>
  </linearGradient>
  <clipPath id="r"><rect width="${totalW}" height="20" rx="3" fill="#fff"/></clipPath>
  <g clip-path="url(#r)">
    <rect width="${labelW}" height="20" fill="#555"/>
    <rect x="${labelW}" width="${valueW}" height="20" fill="${color}"/>
    <rect width="${totalW}" height="20" fill="url(#s)"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="DejaVu Sans,Verdana,Geneva,sans-serif" font-size="11">
    <text x="${labelW / 2}" y="15" fill="#010101" fill-opacity=".3">${label}</text>
    <text x="${labelW / 2}" y="14">${label}</text>
    <text x="${labelW + valueW / 2}" y="15" fill="#010101" fill-opacity=".3">${value}</text>
    <text x="${labelW + valueW / 2}" y="14">${value}</text>
  </g>
</svg>`;
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const owner = (searchParams.get("owner") || "").replace(/[^a-zA-Z0-9_.-]/g, "");
  const repo = (searchParams.get("repo") || "").replace(/[^a-zA-Z0-9_.-]/g, "");
  const format = searchParams.get("format") || "json";

  if (format !== "badge") {
    const rl = await _scoreLimiter.guard(req);
    if (!rl.allowed) {
      return NextResponse.json(rl.body ?? { error: "Too many requests" }, { status: rl.status ?? 429, headers: rl.headers });
    }
  }

  if (!owner || !repo) {
    return NextResponse.json({ error: "owner and repo are required" }, { status: 400 });
  }

  const host = searchParams.get("host") || "github.com";
  if (!(SCAN_HOSTS as string[]).includes(canonicalScanHost(host))) {
    return NextResponse.json({ error: `host must be one of: github.com, merjax.com (gluecron.com is the same host)` }, { status: 400 });
  }

  // Public scans only: a private or unknown-visibility repository takes the same branch as one never scanned.
  const body = await publicScoreFor(owner, repo, host);

  if (format === "badge") {
    if (body.score === null) {
      const svg = buildBadgeSvg(owner, repo, 0, "?", "#6b7280");
      return new NextResponse(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": NEUTRAL_BADGE_CACHE } });
    }
    const svg = buildBadgeSvg(owner, repo, body.score, body.grade as string, body.color as string);
    return new NextResponse(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": BADGE_CACHE } });
  }

  return NextResponse.json(body.score === null ? noPublicScore(owner, repo) : body);
}
