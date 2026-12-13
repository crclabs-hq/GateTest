/**
 * The public score of a PUBLIC repository: the one place a score is computed and the one read behind every public
 * surface that shows it (/api/score and the /score page). A private repository, one whose visibility was never
 * stated, and one never scanned all return null, so neither the score nor the fact of a scan can be read off a
 * response (Craig 2026-11-21: nothing about a private repository is served publicly).
 *
 * Score: 0-100 derived from the latest row in `scan_history`:
 *   - Issues found by the scan (-5 each, up to -50)
 *   - Share of modules that passed, over that run's real module count (+0-10)
 *   - Fix delivery (scan_fix / nuclear tier) -> +5 bonus
 *   - Recent scan (within 7 days) -> no penalty; older -> -5/week
 */

import { createSql } from "@/app/lib/db-driver.js";
import { badgeUrl } from "@/app/lib/site-url";
import { withRef } from "@/app/lib/attribution";
import { getLatestScanForRepo, countModuleStatuses, canonicalScanHost, completenessOfStoredModules } from "@/app/lib/scan-history-store";
import { partialPhrase } from "@/app/lib/health-score";
import { gradeBandColor } from "@/app/lib/scan-grade";

export function computeScore(scan: {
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

type Completeness = ReturnType<typeof completenessOfStoredModules>;

/**
 * The public grade band. The letter and label come from the score; the colour and the qualifier come from the one
 * completeness definition (lib/health-score.js, lib/scan-grade.js `gradeBandColor`): green only when every module
 * ran, amber "Passed, N not checked" when some did not, amber "Passed, coverage not recorded" when the stored row
 * keeps no module summary, D/F stay their own colour. Without a completeness it is `unknown`, never green.
 */
export function scoreGrade(score: number, completeness?: Completeness): { grade: string; label: string; color: string; qualifier: string | null } {
  const c = completeness && completeness.state ? completeness : completenessOfStoredModules(null);
  const [grade, label] = score >= 90 ? ['A', 'Excellent'] : score >= 75 ? ['B', 'Good'] : score >= 60 ? ['C', 'Fair'] : score >= 40 ? ['D', 'Poor'] : ['F', 'Critical'];
  const failing = grade === 'D' || grade === 'F';
  const qualifier = c.state === 'partial' ? partialPhrase(grade, c.notCheckedCount)
    : c.state === 'unknown' ? `${failing ? '' : 'Passed, '}coverage not recorded` : null;
  return { grade, label, color: gradeBandColor(grade, c.state), qualifier };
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
export async function getLatestScan(owner: string, repo: string, host: string) {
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
      module_summary: Array<{ name: string; status: string; issues: number }> | { modules?: Array<{ name: string; status: string; issues: number }>; _severity?: { critical: number; high: number } } | null;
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
      completeness: completenessOfStoredModules(r.module_summary),
    };
  } catch {
    return UNAVAILABLE;
  }
}

const UNAVAILABLE = Symbol("score lookup unavailable");


export type PublicScore = {
  owner: string;
  repo: string;
  score: number | null;
  grade: string | null;
  label?: string;
  color?: string;
  /** "Passed, N not checked" and the like; null when every check ran. */
  qualifier?: string | null;
  lastScan?: { tier: string; scannedAt: string; ageDays: number; issues: number };
  badge?: string;
  readme?: string;
  message?: string;
  /** The lookup could not run: never a score and never "no scans". */
  unavailable?: boolean;
};

/** What a repository with no public score answers. Private, unknown-visibility and never-scanned are all this. */
export function noPublicScore(owner: string, repo: string): PublicScore {
  return { owner, repo, score: null, grade: null, message: "No scans found for this repo" };
}

/** `&host=<host>` for any host but the default github.com, else nothing. */
function hostQuery(host: string): string {
  return canonicalScanHost(host || "github.com") === "github.com" ? "" : `&host=${encodeURIComponent(host)}`;
}

/** The public score body for owner/repo, or the one "no scans" body. Never throws. */
export async function publicScoreFor(owner: string, repo: string, host: string): Promise<PublicScore> {
  const scan = await getLatestScan(owner, repo, host);
  if (scan === UNAVAILABLE) return { ...noPublicScore(owner, repo), message: "Score lookup unavailable", unavailable: true };
  if (!scan) return noPublicScore(owner, repo);
  const score = computeScore(scan);
  const { grade, label, color, qualifier } = scoreGrade(score, scan.completeness);
  const ageDays = Math.round((Date.now() - new Date(scan.scannedAt).getTime()) / 86400000);
  const badge = badgeUrl(`/api/score?owner=${owner}&repo=${repo}${hostQuery(host)}&format=badge`);
  return {
    owner,
    repo,
    score,
    grade,
    label,
    color,
    qualifier,
    lastScan: { tier: scan.tier, scannedAt: scan.scannedAt, ageDays, issues: scan.issues },
    // The badge and the link carry the host the score was read under: a Merjax score's picture must be asked for
    // under Merjax, or it shows another repository's (or no) score beside this one.
    badge,
    // The ref is appended by withRef (pinned by tests/adoption-measurement.test.js), the host after it.
    readme: `[![GateTest Score](${badge})](${withRef(badgeUrl(`/score/${owner}/${repo}`), "badge")}${hostQuery(host)})`,
  };
}
