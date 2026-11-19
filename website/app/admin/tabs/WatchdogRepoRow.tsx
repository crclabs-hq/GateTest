"use client";

/**
 * One repo in the CI Watchdog list, as a glass row (WatchdogPanel.tsx owns
 * the data and the scan-and-fix flow; this only draws).
 *
 * CI state is shape plus word, never colour alone: failing is the found
 * square and "FAILING" (the only amber on the row), passing is the blue
 * circle, pending and "no CI" are rings, stale is a neutral ring: an old run
 * is a reason to look twice, not a finding.
 */

import { StatusLabel } from "../_ui";
import type { MarkKind } from "../_ui/marks";

export interface RepoInfo {
  id: number;
  full_name: string;
  name: string;
  html_url: string;
  private: boolean;
  pushed_at: string;
  pushedAgeDays: number | null;
  default_branch: string;
  latestRun: { conclusion: string | null; status: string; created_at: string; html_url: string; head_branch: string; name: string } | null;
  latestRunAgeDays: number | null;
  ciStatus: "passing" | "failing" | "pending" | "none" | "stale";
}

export interface RepoScanState {
  status: "idle" | "scanning" | "fixing" | "done" | "error";
  prUrl?: string;
  error?: string;
  issues?: number;
  /** The time budget cut the scan and nothing it ran found an issue: not a pass (GT-3.12). */
  notChecked?: string;
}

const CI_MARK: Record<RepoInfo["ciStatus"], MarkKind> = { failing: "blocker", passing: "pass", pending: "notrun", stale: "low", none: "low" };

/** What the scan did on this repo, in words with its mark. */
function ScanOutcome({ state }: { state: RepoScanState | undefined }) {
  if (!state) return null;
  if (state.status === "scanning") return <span className="gt-loading">Scanning…</span>;
  if (state.status === "fixing") return <span className="gt-loading">AI fixing {state.issues} issues…</span>;
  if (state.status === "error") return <StatusLabel kind="failed">{state.error}</StatusLabel>;
  if (state.status !== "done") return null;
  if (state.prUrl) {
    return (
      <a href={state.prUrl} target="_blank" rel="noopener noreferrer" className="gt-admin-btn gt-wd-btn">
        View Fix PR
      </a>
    );
  }
  if (state.issues === 0 && state.notChecked) return <StatusLabel kind="notrun">{state.notChecked}</StatusLabel>;
  if (state.issues === 0) return <StatusLabel kind="pass">No issues found</StatusLabel>;
  return <span className="gt-wd-meta">{state.error || "No auto-fixable issues"}</span>;
}

export function WatchdogRepoRow({ repo, state, onScan }: { repo: RepoInfo; state: RepoScanState | undefined; onScan: () => void }) {
  const isWorking = state?.status === "scanning" || state?.status === "fixing";
  const ciLabel =
    repo.ciStatus === "failing" ? "FAILING" :
    repo.ciStatus === "passing" ? "PASSING" :
    repo.ciStatus === "pending" ? "PENDING" :
    repo.ciStatus === "stale" ? "STALE" : "NO CI";

  // Human age: "today", "3 days ago", "47 days ago". Surfaced prominently so
  // the operator can never miss an old run.
  const ageLabel =
    repo.latestRunAgeDays === null ? null :
    repo.latestRunAgeDays === 0 ? "today" :
    repo.latestRunAgeDays === 1 ? "yesterday" :
    `${repo.latestRunAgeDays} days ago`;

  return (
    <div className="gt-panel gt-wd-row" data-ci={repo.ciStatus} data-state={repo.ciStatus === "failing" ? "fail" : undefined}>
      <div className="gt-wd-in">
        <div className="gt-wd-main">
          <div className="gt-wd-name">
            <a href={repo.html_url} target="_blank" rel="noopener noreferrer" className="gt-mono gt-wd-repo">
              {repo.full_name}
            </a>
            {repo.private && <span className="gt-a-pill">private</span>}
            <StatusLabel kind={CI_MARK[repo.ciStatus]} className="gt-mono gt-wd-ci">
              {ciLabel}
            </StatusLabel>
          </div>
          {repo.latestRun && (
            <div className="gt-wd-meta">
              <span>{repo.latestRun.name}</span>
              <span aria-hidden="true">·</span>
              <span>{repo.latestRun.head_branch}</span>
              <span aria-hidden="true">·</span>
              <span>
                {new Date(repo.latestRun.created_at).toLocaleDateString()}
                {ageLabel ? ` (${ageLabel})` : ""}
              </span>
              <a href={repo.latestRun.html_url} target="_blank" rel="noopener noreferrer">
                view run
              </a>
            </div>
          )}
          {!repo.latestRun && repo.pushedAgeDays !== null && repo.pushedAgeDays > 60 && (
            <div className="gt-wd-meta">no CI · last push {repo.pushedAgeDays} days ago</div>
          )}
        </div>
        <div className="gt-wd-act">
          <ScanOutcome state={state} />
          {!isWorking && (
            <button type="button" onClick={onScan} className="gt-admin-btn gt-admin-btn-primary gt-wd-btn">
              {state?.status === "done" ? "Re-scan" : "Scan & Fix"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
