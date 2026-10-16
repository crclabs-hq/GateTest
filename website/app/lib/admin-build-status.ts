/**
 * Admin build facts — the deployed commit vs `origin/main`, and whether the
 * running build is stale (issue #691; the top bar, the Overview and the
 * /admin/health "Deployed build" panel). One definition, imported by all
 * three (Doctrine #4).
 *
 * STALE MEANS DEPLOYED ≠ MAIN, NEVER AGE (admin PR #6,
 * docs/admin-audit/05-synthesis.md §4 "Shell", proof 6). Until 2026-10-15 a
 * build behind main was stale only once it was older than 24 h — so a deploy
 * that missed the last hour of merges read fresh, the exact case an owner
 * opens this page to catch — and a build that could not be compared read
 * fresh while young. Age is shown; it never decides.
 *
 * The deployed commit + build time are read the same way
 * `/api/platform-status` and `public-status-collect.ts` already do:
 * `GIT_COMMIT` env (a deploy platform may inject its own) else the git SHA
 * `scripts/generate-build-info.js` bakes into `app/data/build-info.json` at
 * build time.
 *
 * `origin/main`'s current tip is read from the GitHub REST "compare" API —
 * best-effort, bounded by a short timeout, and NEVER allowed to fail the
 * caller: a network hiccup or rate limit yields `unknown`, not a thrown
 * error (Doctrine #1 — three-state, never a silent wrong answer).
 */

import buildInfo from "@/app/data/build-info.json";

export interface BuildStatus {
  deployedCommit: string;
  deployedShortCommit: string;
  builtAt: string | null;
  buildAgeSeconds: number | null;
  /**
   * True when deployed ≠ main (behind / diverged / ahead); false only when
   * deployed = main, however old; null when main could not be compared —
   * cannot tell. See isBuildStale().
   */
  buildStale: boolean | null;
  /** The readiness line's relation to main, with its mark. See deployRelation(). */
  relation: DeployRelation;
  main: {
    /** "ahead" | "behind" | "identical" | "diverged" | "unknown" */
    status: "ahead" | "behind" | "identical" | "diverged" | "unknown";
    behindBy: number | null;
    aheadBy: number | null;
    commit: string | null;
    checked: boolean;
    reason?: string;
  };
  checkedAt: string;
}

/** The relation of the deployed build to main, as the readiness line prints it. */
export interface DeployRelation {
  /** A mark from the console's one mark table (app/admin/_ui/marks.ts). */
  mark: "pass" | "high" | "notrun";
  text: string;
}

const COMPARE_TIMEOUT_MS = 2500;

function repoSlug(): string {
  return process.env.GATETEST_REPO || "crclabs-hq/GateTest";
}

function deployedCommit(): string {
  return process.env.GIT_COMMIT ?? buildInfo.commit ?? "unknown";
}

async function compareToMain(commit: string): Promise<BuildStatus["main"]> {
  if (!commit || commit === "unknown") {
    return { status: "unknown", behindBy: null, aheadBy: null, commit: null, checked: false, reason: "deployed commit unknown" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COMPARE_TIMEOUT_MS);
  try {
    const token = process.env.GITHUB_TOKEN || process.env.GATETEST_GITHUB_TOKEN || "";
    const res = await fetch(`https://api.github.com/repos/${repoSlug()}/compare/main...${commit}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "GateTest-Admin/1.0",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: controller.signal,
      cache: "no-store",
    });
    if (!res.ok) {
      return { status: "unknown", behindBy: null, aheadBy: null, commit: null, checked: false, reason: `the compare API answered ${res.status}` };
    }
    const body = (await res.json()) as {
      status?: string;
      behind_by?: number;
      ahead_by?: number;
      base_commit?: { sha?: string };
    };
    const mainSha = body.base_commit?.sha ?? null;
    // GitHub's compare direction here is base(main)...head(deployed): a
    // deployed commit that is "ahead" of main (status: "ahead") means
    // deployed has commits main doesn't — this deployment runs a branch or
    // an unmerged commit. "behind" means main has moved past what's
    // deployed. Both are deployed ≠ main, so both are stale (isBuildStale).
    const status =
      body.status === "ahead" || body.status === "behind" || body.status === "identical" || body.status === "diverged"
        ? body.status
        : "unknown";
    return {
      status,
      behindBy: typeof body.behind_by === "number" ? body.behind_by : null,
      aheadBy: typeof body.ahead_by === "number" ? body.ahead_by : null,
      commit: mainSha,
      checked: true,
    };
  } catch (err) {
    return {
      status: "unknown",
      behindBy: null,
      aheadBy: null,
      commit: null,
      checked: false,
      reason: err instanceof Error ? err.message : "compare failed",
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One definition of "the running build is stale": deployed ≠ main.
 * Identical → never stale, however old. Behind, diverged OR ahead → stale:
 * a build ahead of main runs commits that were never merged (a branch or an
 * unmerged deploy), which is as much "not what was merged" as a build main
 * has moved past (review of Gluecron PR #6498 — it read "Stale: No").
 * Not compared → null (cannot tell, never fresh).
 */
export function isBuildStale(main: BuildStatus["main"]): boolean | null {
  if (main.status === "identical") return false;
  if (main.status === "behind" || main.status === "diverged" || main.status === "ahead") return true;
  return null;
}

/**
 * The readiness line's relation to main — "= main · 0 behind" is the one
 * pass; every stale build (behind, diverged, ahead) is ◆ high (the deployed
 * build is not what was merged); an uncompared build is ◌ cannot tell, with
 * the reason.
 */
export function deployRelation(main: BuildStatus["main"]): DeployRelation {
  const behind = main.behindBy ?? "?";
  switch (main.status) {
    case "identical":
      return { mark: "pass", text: "= main · 0 behind" };
    case "ahead":
      return { mark: "high", text: `≠ main · ${main.aheadBy ?? "?"} ahead` };
    case "behind":
      return { mark: "high", text: `≠ main · ${behind} behind` };
    case "diverged":
      return { mark: "high", text: `≠ main · diverged, ${behind} behind` };
    default:
      return { mark: "notrun", text: `cannot tell — ${main.reason ?? "main could not be compared"}` };
  }
}

export async function getBuildStatus(): Promise<BuildStatus> {
  const commit = deployedCommit();
  const builtAt = buildInfo.builtAt ?? null;
  const now = Date.now();
  const builtAtMs = builtAt ? Date.parse(builtAt) : NaN;
  const buildAgeSeconds = Number.isFinite(builtAtMs) ? Math.max(0, Math.floor((now - builtAtMs) / 1000)) : null;

  const main = await compareToMain(commit);

  return {
    deployedCommit: commit,
    deployedShortCommit: commit === "unknown" ? "unknown" : commit.slice(0, 7),
    builtAt,
    buildAgeSeconds,
    buildStale: isBuildStale(main),
    relation: deployRelation(main),
    main,
    checkedAt: new Date().toISOString(),
  };
}

