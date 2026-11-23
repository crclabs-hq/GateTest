"use client";

import type { ScanCut } from "@/app/lib/scan-outcome";
import { cutFallbackSentence, type FixResult, type ModuleResult, type ScanParams, type ScanResult } from "./scan-state";

/** The progress bar: shown once the client knows there is a scan. */
export function ProgressBar({ loading, scanResult, animIndex, animModules, displayProgress, scanning, isComplete, isFailed, elapsed, formatTime }: {
  loading: boolean; scanResult: ScanResult | null; animIndex: number; animModules: ModuleResult[];
  displayProgress: number; scanning: boolean; isComplete: boolean; isFailed: boolean;
  elapsed: number; formatTime: (s: number) => string;
}) {
  return (
    <>
    {/* Progress — never rendered before the client knows there is a scan */}
    {!loading && (
    <div className="mb-8">
      <div className="flex justify-between items-center text-sm mb-2">
        <span className="text-muted">{scanResult ? `${scanResult.completedModules} modules` : `Module ${animIndex + 1} of ${animModules.length}`}</span>
        <span className="font-bold text-accent">{displayProgress}%</span>
        <span className="text-muted font-mono">{formatTime(elapsed)}</span>
      </div>
      <div className="w-full h-2 bg-[var(--border)] rounded-full overflow-hidden">
        <div className={`h-full rounded-full transition-all duration-700 ${scanning ? "progress-glow" : ""}`}
          style={{
            width: `${displayProgress}%`,
            background: isComplete
              ? (scanResult?.totalIssues || 0) === 0 ? "#059669" : "#059669"
              : isFailed ? "#059669" : "#059669",
          }} />
      </div>
    </div>
    )}
    </>
  );
}

/** The four stat tiles. */
export function StatsGrid({ scanResult, animIndex, elapsed, formatTime }: {
  scanResult: ScanResult | null; animIndex: number; elapsed: number; formatTime: (s: number) => string;
}) {
  return (
    <div className="grid grid-cols-4 gap-3 mb-8">
      {[
        { value: scanResult?.completedModules || animIndex, label: "Modules", color: "text-accent" },
        { value: scanResult?.totalIssues || 0, label: "Issues", color: (scanResult?.totalIssues || 0) > 0 ? "text-accent" : "text-foreground" },
        { value: scanResult?.totalFixed || 0, label: "Fixed", color: "text-success" },
        { value: formatTime(elapsed), label: "Time", color: "text-foreground" },
      ].map((stat) => (
        <div key={stat.label} className="text-center p-4 rounded-xl card">
          <div className={`text-2xl font-bold ${stat.color}`}>{stat.value}</div>
          <div className="text-xs text-muted mt-1">{stat.label}</div>
        </div>
      ))}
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
    <div className={`p-5 rounded-xl border ${
      (scanResult?.totalIssues || 0) === 0 && !cut
        ? "bg-green-50 border-green-200"
        : "bg-amber-50 border-amber-200"
    }`}>
      <p className="font-bold text-foreground">
        {(scanResult?.totalIssues || 0) === 0
          ? (cut
            ? (cut.sentence || cutFallbackSentence(scanResult?.partial?.crashed))
            : "Your code passed all checks.")
          : `${scanResult?.totalIssues} issue${(scanResult?.totalIssues || 0) > 1 ? "s" : ""} need attention.`}
      </p>
      <p className="text-sm text-muted mt-1">
        {scanResult?.completedModules} modules scanned in {scanResult?.duration}ms
      </p>
    </div>

    {/* ── ONE-CLICK FIX HERO — surfaces immediately when issues found on fix tier ── */}
    {(scanResult?.totalIssues || 0) > 0
      && (params.tier === "scan_fix" || params.tier === "nuclear")
      && !fixResult && !fixing && (
      <div
        className="rounded-2xl p-5 flex flex-col sm:flex-row items-start sm:items-center gap-4"
        style={{
          background: "linear-gradient(135deg, rgba(5,150,105,0.12), rgba(8,145,178,0.12))",
          border: "1px solid rgba(5,150,105,0.35)",
        }}
      >
        <div className="flex-1 space-y-1">
          <p className="font-bold text-foreground text-base">
            Fix all {scanResult?.totalIssues} issue{(scanResult?.totalIssues || 0) !== 1 ? "s" : ""} automatically
          </p>
          <p className="text-sm text-muted">
            The fix engine reads each finding, writes the patch, re-validates it, adds a regression test, and opens a pull request. Included in your tier.
          </p>
        </div>
        <button
          onClick={runFix}
          className="shrink-0 px-7 py-3.5 rounded-xl text-sm font-bold text-white shadow-lg transition-all hover:scale-[1.03] active:scale-[0.98]"
          style={{ background: "linear-gradient(135deg, #059669, #0891b2)" }}
        >
          Open Fix PR →
        </button>
      </div>
    )}
    </>
  );
}
