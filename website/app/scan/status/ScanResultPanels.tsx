"use client";

import type { ScanCut } from "@/app/lib/scan-outcome";
import { formatMs } from "@/app/components/report/report-logic";
import { cutFallbackSentence, fixScopeSentence, notAPassLine, type FixResult, type ModuleResult, type ScanResult } from "./scan-state";

/**
 * The progress strip for the run THIS page started (one POST /api/scan/run, made by the terminal). The bar is an
 * estimate and says so; a scan the server reports as queued or running shows the wait panel instead, which has no
 * percentage at all.
 */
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
export function ResultSummary({ scanResult, cut, notRunAll, clean, totalIssues, fixTier, fixableCount, fixResult, fixing, runFix }: {
  scanResult: ScanResult | null; cut: ScanCut | null; notRunAll: string[]; clean: boolean; totalIssues: number;
  fixTier: boolean; fixableCount: number; fixResult: FixResult | null; fixing: boolean; runFix: () => void;
}) {
  const zero = typeof scanResult?.totalIssues === "number" && scanResult.totalIssues === 0;
  return (
    <>
    {/* Result summary: "passed all checks" only for a clean run (scan-state isClean), never for one that skipped something */}
    <section className="glass-card rp-card rp-panel" data-summary={zero && !cut && clean ? "clear" : "attention"}>
      <h2>
        {zero && clean
          ? "Your code passed all checks."
          : (scanResult?.totalIssues || 0) === 0
          ? (cut
            ? (cut.sentence || cutFallbackSentence(scanResult?.partial?.crashed))
            : notAPassLine({ totalIssues: scanResult?.totalIssues, modules: scanResult?.modules ?? [], notRun: notRunAll }))
          : `${scanResult?.totalIssues} issue${(scanResult?.totalIssues || 0) > 1 ? "s" : ""} need attention.`}
      </h2>
      <p className="!mb-0">
        {scanResult?.completedModules} module{scanResult?.completedModules === 1 ? "" : "s"} scanned in {formatMs(scanResult?.duration ?? NaN)}
      </p>
    </section>

    {/* One-click fix: surfaces immediately when fixable issues are found on a fix tier */}
    {totalIssues > 0 && fixTier && fixableCount > 0 && !fixResult && !fixing && (
      <section className="glass-card rp-card rp-panel flex flex-col sm:flex-row items-start sm:items-center gap-4">
        <div className="flex-1">
          <h2>{fixScopeSentence(totalIssues, fixableCount)}</h2>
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
