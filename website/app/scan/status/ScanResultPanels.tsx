"use client";

import type { ScanCut } from "@/app/lib/scan-outcome";
import { cutFallbackSentence, fixScopeSentence, formatDuration, notAPassLine, type FixResult, type ScanResult } from "./scan-state";

/** The stat tiles: a finished scan's real numbers. */
export function StatsGrid({ scanResult, totalIssues, notRunAll, formatTime }: {
  scanResult: ScanResult; totalIssues: number; notRunAll: string[]; formatTime: (ms: number) => string;
}) {
  return (
    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-8">
      {[
        { value: scanResult.completedModules, label: "Modules run" },
        { value: totalIssues, label: "Issues" },
        { value: notRunAll.length, label: "Not checked" },
        { value: formatTime(scanResult.duration), label: "Scan time" },
      ].map((stat) => (
        <div key={stat.label} className="text-center p-4 rounded-xl card">
          <div className="text-2xl font-bold text-foreground">{stat.value}</div>
          <div className="text-xs text-muted mt-1">{stat.label}</div>
        </div>
      ))}
    </div>
  );
}

/** The result summary card and the one-click fix hero for a completed scan. */
export function ResultSummary({ scanResult, cut, notRunAll, clean, totalIssues, fixTier, fixableCount, fixResult, fixing, runFix }: {
  scanResult: ScanResult | null; cut: ScanCut | null; notRunAll: string[]; clean: boolean; totalIssues: number;
  fixTier: boolean; fixableCount: number; fixResult: FixResult | null; fixing: boolean; runFix: () => void;
}) {
  return (
    <>
    {/* Result summary */}
    <div className={`p-5 rounded-xl border ${
      (scanResult?.totalIssues || 0) === 0 && !cut && clean
        ? "bg-success/10 border-success/30"
        : "bg-[var(--surface-solid)] border-border border-l-4 border-l-accent"
    }`}>
      <p className="font-bold text-foreground">
        {typeof scanResult?.totalIssues === "number" && scanResult.totalIssues === 0 && clean
          ? "Your code passed all checks."
          : (scanResult?.totalIssues || 0) === 0
          ? (cut
            ? (cut.sentence || cutFallbackSentence(scanResult?.partial?.crashed))
            : notAPassLine({ totalIssues: scanResult?.totalIssues, modules: scanResult?.modules ?? [], notRun: notRunAll }))
          : `${scanResult?.totalIssues} issue${(scanResult?.totalIssues || 0) > 1 ? "s" : ""} need attention.`}
      </p>
      <p className="text-sm text-muted mt-1">
        {scanResult?.completedModules} module{scanResult?.completedModules === 1 ? "" : "s"} scanned in {formatDuration(scanResult?.duration)}
      </p>
    </div>

    {/* ── ONE-CLICK FIX HERO — surfaces immediately when issues found on fix tier ── */}
    {totalIssues > 0 && fixTier && fixableCount > 0 && !fixResult && !fixing && (
      <div className="rounded-2xl p-5 flex flex-col sm:flex-row items-start sm:items-center gap-4 border border-accent/40 bg-accent/10">
        <div className="flex-1 space-y-1">
          <p className="font-bold text-foreground text-base">{fixScopeSentence(totalIssues, fixableCount)}</p>
          <p className="text-sm text-muted">
            The fix engine reads each finding, writes the patch, re-validates it, adds a regression test, and opens a pull request. Included in your tier.
          </p>
        </div>
        <button
          onClick={runFix}
          className="shrink-0 px-7 py-3.5 rounded-xl text-sm font-bold text-white bg-brand shadow-lg transition-all hover:scale-[1.03] active:scale-[0.98]"
        >
          Open Fix PR →
        </button>
      </div>
    )}
    </>
  );
}
