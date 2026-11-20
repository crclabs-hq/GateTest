"use client";

import { useState, useEffect, useCallback } from "react";
import { cutOfResponse } from "@/app/lib/scan-outcome";
import { Mark, StatusLabel } from "../_ui";
import { WatchdogRepoRow, type RepoInfo, type RepoScanState } from "./WatchdogRepoRow";
import "../overview/glass-parts.css";
import "./watchdog.css";

// Watchdog Panel — multi-repo CI health + batch scan-and-fix

// Anything older than this on the default branch is treated as stale —
// the operator should never auto-fix code whose last CI signal is from
// months ago, because the file under that finding has probably already
// moved on and the fix loop would patch the wrong line.
const STALE_RUN_DAYS = 30;

// Parse a JSON body without letting a non-JSON error page (a proxy 502, an
// HTML 500) throw away the HTTP status that explains it.
async function readJsonBody(res: Response): Promise<Record<string, unknown>> {
  try {
    const d = await res.json();
    return d && typeof d === "object" ? (d as Record<string, unknown>) : {};
  } catch { /* error-ok — non-JSON body; the caller still reports res.status */
    return {};
  }
}

// "HTTP 503: Database not configured" — status plus the server's own reason.
function httpFailure(res: Response, data: Record<string, unknown>): string {
  const reason = data.error || data.message || res.statusText || "no reason given";
  return `HTTP ${res.status}: ${String(reason)}`;
}

export function WatchdogPanel() {
  const [repos, setRepos] = useState<RepoInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<"all" | "failing">("failing");
  const [scanStates, setScanStates] = useState<Record<string, RepoScanState>>({});
  const [batchRunning, setBatchRunning] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/admin/repos");
      if (!res.ok) {
        const d = await res.json();
        setError(d.error || `HTTP ${res.status}`);
        return;
      }
      const d = await res.json();
      setRepos(d.repos || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load repos");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function scanAndFix(repo: RepoInfo) {
    // Guard rail — if the operator is single-clicking a stale repo, make sure
    // they meant it. The scan itself is always fresh, but a "Fix PR" against
    // a repo that hasn't been touched in months is almost certainly not what
    // they want (file may have moved, branch may be dead, etc.).
    if (repo.ciStatus === "stale") {
      const ageNote = repo.latestRunAgeDays !== null
        ? `Last CI run: ${repo.latestRunAgeDays} days ago.`
        : (repo.pushedAgeDays !== null ? `Last push: ${repo.pushedAgeDays} days ago.` : "Repo looks inactive.");
      const ok = window.confirm(
        `${repo.full_name} is marked STALE.\n\n${ageNote}\n\n` +
        `A fresh scan will run, but auto-fix on stale code can target lines that have already moved. ` +
        `Proceed anyway?`
      );
      if (!ok) return;
    }
    setScanStates((s) => ({ ...s, [repo.full_name]: { status: "scanning" } }));
    try {
      // Step 1: scan
      const scanRes = await fetch("/api/scan/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoUrl: repo.html_url, tier: "full" }),
      });
      const scanData = await readJsonBody(scanRes);
      if (!scanRes.ok) {
        // A failed scan is NOT "0 issues" — say what failed, with the status.
        setScanStates((s) => ({ ...s, [repo.full_name]: { status: "error", error: `Scan failed — ${httpFailure(scanRes, scanData)}` } }));
        return;
      }
      if (typeof scanData.totalIssues !== "number") {
        setScanStates((s) => ({ ...s, [repo.full_name]: { status: "error", error: `Scan not checked — HTTP ${scanRes.status} response had no totalIssues` } }));
        return;
      }
      const issues = scanData.totalIssues;

      if (issues === 0) {
        // A cut run with no findings checked less than it was asked to: say so, never "No issues found".
        const cut = cutOfResponse(scanData);
        setScanStates((s) => ({ ...s, [repo.full_name]: { status: "done", issues: 0, ...(cut ? { notChecked: cut.sentence || (cut.status === "NOT_CHECKED" ? "Not checked" : "Partial") } : {}) } }));
        return;
      }

      // Step 2: fix
      setScanStates((s) => ({ ...s, [repo.full_name]: { status: "fixing", issues } }));
      const fixableIssues = (scanData.fixableIssues as Array<{ file: string; issue: string; module: string }>) || [];

      if (fixableIssues.length === 0) {
        setScanStates((s) => ({ ...s, [repo.full_name]: { status: "done", issues, error: "No auto-fixable issues" } }));
        return;
      }

      const fixRes = await fetch("/api/scan/fix", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoUrl: repo.html_url, issues: fixableIssues, tier: "full" }),
      });
      const fixData = await readJsonBody(fixRes);
      if (!fixRes.ok) {
        setScanStates((s) => ({ ...s, [repo.full_name]: { status: "error", issues, error: `Fix failed — ${httpFailure(fixRes, fixData)}` } }));
        return;
      }
      setScanStates((s) => ({
        ...s,
        [repo.full_name]: {
          status: "done",
          issues,
          prUrl: typeof fixData.prUrl === "string" ? fixData.prUrl : undefined,
          error: fixData.prUrl ? undefined : String(fixData.error || fixData.message || "Fix returned no PR"),
        },
      }));
      // Refresh repo list so CI status reflects any changes
      void load();
    } catch (err) {
      setScanStates((s) => ({
        ...s,
        [repo.full_name]: { status: "error", error: err instanceof Error ? err.message : "Failed" },
      }));
    }
  }

  async function fixAllFailing() {
    // Batch fix ONLY touches repos whose latest CI run is on the default branch
    // AND was within STALE_RUN_DAYS. Anything older is excluded — the operator
    // can still click "Scan & Fix" on a stale repo individually (which triggers
    // a confirm prompt), but they can never get there via the batch button.
    const failing = repos.filter(
      (r) =>
        r.ciStatus === "failing" &&
        (r.latestRunAgeDays === null || r.latestRunAgeDays <= STALE_RUN_DAYS)
    );
    setBatchRunning(true);
    for (const repo of failing) {
      const current = scanStates[repo.full_name];
      if (current?.status === "scanning" || current?.status === "fixing") continue;
      await scanAndFix(repo);
    }
    setBatchRunning(false);
  }

  const displayed = filter === "failing" ? repos.filter((r) => r.ciStatus === "failing") : repos;
  const failCount = repos.filter(
    (r) =>
      r.ciStatus === "failing" &&
      (r.latestRunAgeDays === null || r.latestRunAgeDays <= STALE_RUN_DAYS)
  ).length;
  const staleCount = repos.filter((r) => r.ciStatus === "stale").length;
  const passCount = repos.filter((r) => r.ciStatus === "passing").length;

  return (
    <div className="gt-wd">
      {/* Header bar */}
      <section className="gt-panel" aria-label="CI Watchdog">
        <div className="gt-panel-h">
          <h2>CI Watchdog</h2>
          <span className="gt-read-stamp">all your repos, failing ones first</span>
        </div>
        <div className="gt-a-b">
          <p className="gt-a-note">GateTest scans each repo and opens a fix pull request for what it can fix.</p>
          <div className="gt-a-acts gt-wd-bar">
            <button type="button" onClick={load} disabled={loading} className="gt-admin-btn">
              {loading ? "Loading…" : "Refresh"}
            </button>
            {failCount > 0 && (
              <button type="button" onClick={fixAllFailing} disabled={batchRunning || loading} className="gt-admin-btn gt-admin-btn-primary">
                {batchRunning ? "Fixing…" : `Fix All ${failCount} Failing`}
              </button>
            )}
          </div>
        </div>
        {/* Stats row: each count is a mark and a word */}
        {!loading && repos.length > 0 && (
          <div className="gt-a-foot gt-wd-stats">
            <StatusLabel kind="blocker">
              <b>{failCount}</b> failing (recent)
            </StatusLabel>
            <StatusLabel kind="pass">
              <b>{passCount}</b> passing
            </StatusLabel>
            {staleCount > 0 && (
              <StatusLabel kind="low">
                <b>{staleCount}</b> stale ({STALE_RUN_DAYS}+ days)
              </StatusLabel>
            )}
            <span className="gt-a-hint">{repos.length} total repos</span>
          </div>
        )}
      </section>

      {/* Filter: glass pills, the chosen one lit */}
      {!loading && repos.length > 0 && (
        <div className="gt-a-pills" role="group" aria-label="Filter repos">
          {(["failing", "all"] as const).map((f) => (
            <button key={f} type="button" onClick={() => setFilter(f)} aria-pressed={filter === f} className="gt-a-pill gt-wd-filter" data-on={filter === f ? "true" : undefined}>
              {f === "failing" ? `Failing (${failCount})` : `All repos (${repos.length})`}
            </button>
          ))}
        </div>
      )}

      {/* Error */}
      {error && (
        <div role="alert" className="gt-a-banner" data-state="fail">
          <Mark kind="failed" />
          <span>
            <b>Could not load repos:</b> {error}
            {error.includes("token") && (
              <>
                {" "}
                Set <code>GATETEST_GITHUB_TOKEN</code> or <code>GITHUB_TOKEN</code> in Admin → Secrets.
              </>
            )}
          </span>
        </div>
      )}

      {/* Loading: a plain sentence, never a fake row */}
      {loading && (
        <p className="gt-loading" aria-busy="true">
          Reading your repos…
        </p>
      )}

      {/* Repo list */}
      {!loading && displayed.length === 0 && !error && (
        <p className="gt-a-banner">
          <Mark kind="notrun" />
          <span>{filter === "failing" ? "No failing workflows." : "No repos found."}</span>
        </p>
      )}

      {!loading &&
        displayed.map((repo) => (
          <WatchdogRepoRow key={repo.id} repo={repo} state={scanStates[repo.full_name]} onScan={() => scanAndFix(repo)} />
        ))}
    </div>
  );
}
