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
import { acceptableName } from "@/app/score/parse-repo.js";
import { canonicalScanHost, SCAN_HOSTS } from "@/app/lib/scan-history-store";
import { publicScoreFor, noPublicScore } from "@/app/lib/public-score";

// Public and unauthenticated: a per-IP limit on the JSON stops a loop over repo names (existence is not told
// either way, see GET). The badge is exempt: README images are fetched through shared proxy IPs, where a 429
// would break the picture, and it is the same bytes for private, unknown and unscanned.
const _scoreLimiter = dbLimiter({ namespace: "score-public", preset: "publicApi", failMode: "open" });

// A badge is cached only briefly, so a repository that turns private stops showing within a minute.
const BADGE_CACHE = "public, max-age=60, s-maxage=60";

function buildBadgeSvg(owner: string, repo: string, score: number, grade: string, color: string): string {
  return badgeSvg(`${owner}/${repo}`, `GateTest ${grade} (${score}/100)`, color);
}

/** label and value are validated names or fixed words, never raw input: they go into SVG text unescaped. */
function badgeSvg(label: string, value: string, color: string): string {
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

/**
 * The grey badge: no scan on record, an address the lookup refuses, or a lookup
 * that could not run. Always an image with status 200, never a grade:
 *   - A README <img> points here and its URL can never be edited. Image proxies
 *     (GitHub's camo among them) only pass 2xx image responses, so a 400/503 would
 *     show a broken image where a grey "?" says what is true. The JSON format keeps
 *     400 and 503; a badge says the same thing in `X-Score-Status` for machines.
 *   - Cache: every grey badge is public for 60 s, like a graded one, so a repository that turns private
 *     stops showing within a minute (private-repos-private) and an outage is retried within a minute
 *     without every README view reaching the database.
 */
function greyBadge(label: string, value: string, status: "no-scan" | "invalid" | "unavailable") {
  const cache = BADGE_CACHE;
  return new NextResponse(badgeSvg(label, value, "#6b7280"), { headers: { "Content-Type": "image/svg+xml", "Cache-Control": cache, "X-Score-Status": status } });
}

function refuse(format: string, error: string, status: number, status2: "invalid" | "unavailable" = "invalid") {
  if (format === "badge") return greyBadge("GateTest", status2, status2);
  return NextResponse.json({ error }, { status, headers: status2 === "unavailable" ? { "Cache-Control": "no-store" } : undefined });
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const owner = searchParams.get("owner") || "";
  const repo = searchParams.get("repo") || "";
  const format = searchParams.get("format") || "json";

  if (format !== "badge") {
    const rl = await _scoreLimiter.guard(req);
    if (!rl.allowed) {
      return NextResponse.json(rl.body ?? { error: "Too many requests" }, { status: rl.status ?? 429, headers: rl.headers });
    }
  }

  if (!owner || !repo) {
    return refuse(format, "owner and repo are required", 400);
  }

  const host = searchParams.get("host") || "github.com";
  if (!(SCAN_HOSTS as string[]).includes(canonicalScanHost(host))) {
    return refuse(format, "host must be one of: github.com, merjax.com (gluecron.com is the same host)", 400);
  }
  // Rejected, not "cleaned": stripping characters used to turn `a/b` into `ab`
  // and answer for a different repository (those characters are the only thing
  // refused: every name the lookup ever answered for still is). Length bounds are
  // the host's (parse-repo.js `limitsFor`; Merjax's are an abuse bound, not measured).
  // Before any lookup, and before the badge (whose width grows with the name) is built.
  if (!acceptableName(owner, repo, host)) {
    return refuse(format, "owner and repo may use letters, digits, dots, hyphens and underscores only, and must be within the host's length limits", 400);
  }

  // Public scans only: a private or unknown-visibility repository takes the same branch as one never scanned.
  const body = await publicScoreFor(owner, repo, host);
  // A lookup that could not run is not "no scan" and never a grade.
  if (body.unavailable) return refuse(format, "score lookup unavailable", 503, "unavailable");

  if (format === "badge") {
    if (body.score === null) {
      return greyBadge(`${owner}/${repo}`, "GateTest ? (0/100)", "no-scan");
    }
    const svg = buildBadgeSvg(owner, repo, body.score, body.grade as string, body.color as string);
    return new NextResponse(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": BADGE_CACHE } });
  }

  return NextResponse.json(body.score === null ? noPublicScore(owner, repo) : body);
}
