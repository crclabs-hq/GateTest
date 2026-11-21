/**
 * GateTest Score API
 *
 * GET /api/score?owner=acme&repo=payments-api
 * Returns the public GateTest score for a repo based on scan history.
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
import { createSql } from "@/app/lib/db-driver.js";
import { badgeUrl } from "@/app/lib/site-url";
import { withRef } from "@/app/lib/attribution";
import { acceptableName } from "@/app/score/parse-repo.js";
import { getLatestScanForRepo, countModuleStatuses, canonicalScanHost, SCAN_HOSTS } from "@/app/lib/scan-history-store";

function computeScore(scan: {
  issues: number;
  modulesPassed: number;
  totalModules: number;
  tier: string;
  scannedAt: string;
}): number {
  let score = 100;

  // Deduct for issues found by the scan. `scan_history` records a single
  // `total_issues` count and does not split errors from warnings, so this is
  // one deduction rather than two — the previous split was reading
  // errors_FIXED and warnings_FIXED, which penalised customers for having
  // their problems fixed. One honest term beats two inverted ones.
  score -= Math.min(50, scan.issues * 5);

  // Bonus for modules that actually passed, over the real denominator for
  // that run. Never a hardcoded module count.
  if (scan.totalModules > 0) {
    const passRate = scan.modulesPassed / scan.totalModules;
    score += Math.round(passRate * 10);
  }

  // Fix tier bonus
  if (scan.tier === 'scan_fix' || scan.tier === 'nuclear') {
    score += 5;
  }

  // Staleness penalty
  const daysSince = (Date.now() - new Date(scan.scannedAt).getTime()) / 86400000;
  if (daysSince > 7) score -= Math.floor((daysSince - 7) / 7) * 5;

  return Math.max(0, Math.min(100, Math.round(score)));
}

function scoreGrade(score: number): { grade: string; label: string; color: string } {
  if (score >= 90) return { grade: 'A', label: 'Excellent', color: '#10b981' };
  if (score >= 75) return { grade: 'B', label: 'Good', color: '#3b82f6' };
  if (score >= 60) return { grade: 'C', label: 'Fair', color: '#f59e0b' };
  if (score >= 40) return { grade: 'D', label: 'Poor', color: '#f97316' };
  return { grade: 'F', label: 'Critical', color: '#ef4444' };
}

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
 * Latest SCAN for a repo, read from `scan_history`.
 *
 * This used to read `fixes_log`, which is a log of auto-fix PRs, not scans.
 * Every input it took was inverted against the name it was given:
 *
 *   errors_fixed        AS errors          -> score -= errors * 5
 *       so the more errors we FIXED for a customer, the WORSE their public
 *       grade became.
 *   array_length(modules_fired,1) AS modules_passed -> score += passRate * 10
 *       `modules_fired` is the modules that found something (and is capped at
 *       20 on write), presented as modules that PASSED — so the more of our
 *       modules reported problems, the HIGHER the grade.
 *   totalModules: 90    hardcoded
 *       a hand-typed denominator driving a customer-facing letter grade, in
 *       a repo whose Bible rule is "never hand-write a module count, import
 *       it". It escaped tests/module-count-sync.test.js only because that
 *       test matches three-digit claims and 90 has two.
 *
 * `scan_history` is the table that actually records scans: real issue counts,
 * the real `total_modules` for that run, and a per-module summary carrying
 * each module's status. No denominator is invented here.
 *
 * When there is no scan row we return null and the caller answers "No scans
 * found for this repo". That is the correct answer for a repo we have not
 * scanned — better than deriving a grade from a fix log that cannot express
 * pass or fail.
 */
async function getLatestScan(owner: string, repo: string, host: string) {
  const dbUrl = process.env.DATABASE_URL;
  // Not configured, or the lookup threw: "could not check", never "no scan".
  if (!dbUrl) return UNAVAILABLE;

  try {
    const sql = createSql(dbUrl);
    // Scans are stored under a hash of the repo URL, never the cleartext URL.
    // One named host only (default github.com): a same-named repo on another
    // host must never supply the score shown for this one.
    const r = (await getLatestScanForRepo(sql, owner, repo, host)) as {
      tier: string;
      total_issues: number;
      total_modules: number;
      module_summary: Array<{ name: string; status: string; issues: number }> | null;
      scannedAt: string;
    } | null;
    if (!r) return null;

    // A module counts as passed only if its status normalises to passed. An
    // unrecognised status is counted as unknown, not as a pass.
    const modulesPassed = countModuleStatuses(r.module_summary).passed;

    return {
      issues: Number(r.total_issues) || 0,
      modulesPassed,
      totalModules: Number(r.total_modules) || 0,
      tier: r.tier,
      scannedAt: r.scannedAt,
    };
  } catch {
    return UNAVAILABLE;
  }
}

const UNAVAILABLE = Symbol("score lookup unavailable");

/**
 * The grey badge: no scan on record, an address the lookup refuses, or a lookup
 * that could not run. Always an image with status 200, never a grade:
 *   - A README <img> points here and its URL can never be edited. Image proxies
 *     (GitHub's camo among them) only pass 2xx image responses, so a 400/503 would
 *     show a broken image where a grey "?" says what is true. The JSON format keeps
 *     400 and 503; a badge says the same thing in `X-Score-Status` for machines.
 *   - Cache: no scan (the base's own "no-cache"); invalid is deterministic but
 *     short (5 min) so a corrected rule or a typo fix shows soon; unavailable is
 *     public for 60 s so an outage is retried within a minute without every
 *     README view reaching the database.
 */
function greyBadge(label: string, value: string, status: "no-scan" | "invalid" | "unavailable") {
  const cache = status === "no-scan" ? "no-cache" : status === "invalid" ? "public, max-age=300" : "public, max-age=60";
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

  const scan = await getLatestScan(owner, repo, host);

  if (scan === UNAVAILABLE) {
    // A lookup that could not run is not "no scan" and never a grade.
    return refuse(format, "score lookup unavailable", 503, "unavailable");
  }

  if (!scan) {
    if (format === "badge") {
      return greyBadge(`${owner}/${repo}`, "GateTest ? (0/100)", "no-scan");
    }
    return NextResponse.json({ owner, repo, score: null, grade: null, message: "No scans found for this repo" });
  }

  const score = computeScore(scan);
  const { grade, label, color } = scoreGrade(score);
  const ageDays = Math.round((Date.now() - new Date(scan.scannedAt).getTime()) / 86400000);

  if (format === "badge") {
    const svg = buildBadgeSvg(owner, repo, score, grade, color);
    return new NextResponse(svg, {
      headers: {
        "Content-Type": "image/svg+xml",
        "Cache-Control": "public, max-age=3600",
      },
    });
  }

  // A repository on the other host must not wear a badge or link that reads github.com.
  const onMerjax = canonicalScanHost(host) !== SCAN_HOSTS[0];
  const hostQ = onMerjax ? "&host=merjax.com" : "";
  const pageHostQ = onMerjax ? "?host=merjax.com" : "";
  return NextResponse.json({
    owner,
    repo,
    score,
    grade,
    label,
    color,
    lastScan: {
      tier: scan.tier,
      scannedAt: scan.scannedAt,
      ageDays,
      issues: scan.issues,
    },
    badge: badgeUrl(`/api/score?owner=${owner}&repo=${repo}&format=badge${hostQ}`),
    readme: `[![GateTest Score](${badgeUrl(`/api/score?owner=${owner}&repo=${repo}&format=badge${hostQ}`)})](${withRef(badgeUrl(`/score/${owner}/${repo}${pageHostQ}`), "badge")})`,
  });
}
