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
 * The deployed commit + build time come from the ONE build-stamp definition
 * `/api/platform-status` and `public-status-collect.ts` import
 * (`app/lib/engine-build.js`): `GIT_COMMIT` env (a deploy platform may inject
 * its own) else the git SHA `scripts/generate-build-info.js` bakes into
 * `app/data/build-info.json` at build time.
 *
 * Main's tip is read from MERJAX (the code of record; the GitHub mirror is
 * frozen and its 401 was the "compare API answered 401" header) —
 * best-effort, bounded by a short timeout, and NEVER allowed to fail the
 * caller: a network hiccup or rate limit yields `unknown`, not a thrown
 * error (Doctrine #1 — three-state, never a silent wrong answer).
 */

import * as engineBuild from "@/app/lib/engine-build";
import * as gitHostConfig from "@/app/lib/git-host-config";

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
/** Merjax's commits listing is capped; the deployed commit is searched in main's latest page. */
const MAIN_WINDOW = 100;
/** The code of record (CLAUDE.md): the GitHub mirror is frozen and is never read for this. */
const MAIN_REPO = "ccantynz/gatetest";

function notRead(reason: string): BuildStatus["main"] {
  return { status: "unknown", behindBy: null, aheadBy: null, commit: null, checked: false, reason };
}

/**
 * Deployed commit vs Merjax `main`, from the git host's commits listing
 * (GET /api/v2/repos/:o/:r/commits?ref=main&limit=100, the same call
 * gluecron-client.ts uses for a branch head). The app uses no Merjax compare
 * endpoint, so: head = deployed -> identical; deployed at index N in main's
 * latest page -> N behind; deployed not in that page -> "diverged", count not
 * read (it may be ahead, on a branch, or further behind).
 */
async function compareToMain(commit: string): Promise<BuildStatus["main"]> {
  if (!commit || commit === "unknown") return notRead("deployed commit unknown");
  const token = gitHostConfig.merjaxEnv("API_TOKEN") || "";
  if (!token) return notRead("not read: no git host read token is configured (MERJAX_API_TOKEN)");
  const base = gitHostConfig.gitHostBaseUrl().replace(/\/+$/, "");
  const [owner, repo] = MAIN_REPO.split("/");
  const url = `${base}/api/v2/repos/${owner}/${repo}/commits?ref=main&limit=${MAIN_WINDOW}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COMPARE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "GateTest-Admin/1.0", Authorization: `Bearer ${token}` },
      signal: controller.signal,
      cache: "no-store",
    });
    if (res.status === 401 || res.status === 403) return notRead("not read: the git host refused the read token");
    if (!res.ok) return notRead(`not read: the git host answered ${res.status}`);
    const list = (await res.json()) as unknown;
    const shas = (Array.isArray(list) ? list : [])
      .map((c) => (c && typeof (c as { sha?: unknown }).sha === "string" ? (c as { sha: string }).sha.toLowerCase() : ""))
      .filter((x) => /^[0-9a-f]{40}$/.test(x));
    if (shas.length === 0) return notRead("not read: the git host returned no commits for main");
    const mainSha = shas[0];
    const idx = shas.indexOf(commit.toLowerCase());
    if (idx === 0) return { status: "identical", behindBy: 0, aheadBy: 0, commit: mainSha, checked: true };
    if (idx > 0) return { status: "behind", behindBy: idx, aheadBy: 0, commit: mainSha, checked: true };
    return {
      status: "diverged",
      behindBy: null,
      aheadBy: null,
      commit: mainSha,
      checked: true,
      reason: `the deployed commit is not in main's latest ${MAIN_WINDOW}; count not read`,
    };
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    return notRead(aborted ? `not read: the git host did not answer within ${COMPARE_TIMEOUT_MS} ms` : `not read: ${err instanceof Error ? err.message : "the read failed"}`);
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
  const { commit, builtAt } = engineBuild.buildStamp();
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

