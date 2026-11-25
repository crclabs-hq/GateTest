"use client";

import type { ScanCut } from "@/app/lib/scan-outcome";
import { formatMs } from "@/app/components/report/report-logic";
import { cutFallbackSentence, type FixResult, type ModuleResult, type ScanParams, type ScanResult } from "./scan-state";

/** The progress strip: shown once the client knows there is a scan; the bar is an estimate while it runs. */
export function ProgressBar({ loading, scanResult, animIndex, animModules, displayProgress, scanning, isComplete, isFailed, elapsed, formatTime }: {
  loading: boolean; scanResult: ScanResult | null; animIndex: number; animModules: ModuleResult[];
  displayProgress: number; scanning: boolean; isComplete: boolean; isFailed: boolean;
  elapsed: number; formatTime: (s: number) => string;
}) {
  // A failed or expired run has no progress to show: a bar at 100% under "Scan Failed" would read as done.
  // A finished run has the verdict and the tally above; a full bar under them says nothing the hero does not.
  if (loading || isFailed || isComplete || scanResult?.status === "expired") return null;
  const label = scanResult ? `${scanResult.completedModules} modules` : `Module ${animIndex + 1} of ${animModules.length} · estimate`;
  const outcome = isComplete ? "Scan finished." : scanning ? "Scan running." : "";
  return (
    <div className="rp-progress" data-progress>
      <div className="rp-progress-top">
        <span>{label}</span>
        <span className="pct">{displayProgress}%</span>
        <span className="clk">{formatTime(elapsed)}</span>
      </div>
      <div
        className="rp-track"
        role="progressbar"
        aria-label={scanning ? "Scan progress (estimate)" : "Scan progress"}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={displayProgress}
      >
        <div className="rp-fill" style={{ width: `${displayProgress}%` }} />
      </div>
      <p className="sr-only" role="status" aria-live="polite">{outcome}</p>
    </div>
  );
}

/** The result summary card and the one-click fix hero for a completed scan. */
export function ResultSummary({ scanResult, cut, params, fixResult, fixing, runFix }: {
  scanResult: ScanResult | null; cut: ScanCut | null; params: ScanParams;
  fixResult: FixResult | null; fixing: boolean; runFix: () => void;
}) {
  return (
    <>
    {/* Result summary */}
    <section className="glass-card rp-card rp-panel" data-summary={(scanResult?.totalIssues || 0) === 0 && !cut ? "clear" : "attention"}>
      <h2>
        {(scanResult?.totalIssues || 0) === 0
          ? (cut
            ? (cut.sentence || cutFallbackSentence(scanResult?.partial?.crashed))
            : "Your code passed all checks.")
          : `${scanResult?.totalIssues} issue${(scanResult?.totalIssues || 0) > 1 ? "s" : ""} need attention.`}
      </h2>
      <p className="!mb-0">
        {scanResult?.completedModules} modules scanned in {formatMs(scanResult?.duration ?? NaN)}
      </p>
    </section>

    {/* One-click fix: surfaces immediately when issues are found on a fix tier */}
    {(scanResult?.totalIssues || 0) > 0
      && (params.tier === "scan_fix" || params.tier === "nuclear")
      && !fixResult && !fixing && (
      <section className="glass-card rp-card rp-panel flex flex-col sm:flex-row items-start sm:items-center gap-4">
        <div className="flex-1">
          <h2>
            Fix all {scanResult?.totalIssues} issue{(scanResult?.totalIssues || 0) !== 1 ? "s" : ""} automatically
          </h2>
          <p className="!mb-0">
            The fix engine reads each finding, writes the patch, re-validates it, adds a regression test, and opens a pull request. Included in your tier.
          </p>
        </div>
        <button onClick={runFix} className="btn-primary rp-btn shrink-0">Open fix PR</button>
      </section>
    )}
    </>
  );
}
