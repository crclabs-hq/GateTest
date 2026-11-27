"use client";

import type { ScanCut } from "@/app/lib/scan-outcome";
import REGISTRY_MODULES from "@/app/lib/mcp-remote-modules.json";
import { ModuleRows } from "./ScanStatusPanels";
import { formatMs } from "@/app/components/report/report-logic";
import { cutFallbackSentence, fixScopeSentence, notAPassLine, type FixResult, type ModuleResult, type ScanResult } from "./scan-state";

/** The Quick tier's four modules; every other tier runs the registry's list (the hosted MCP manifest, generated from src/core/registry.js). */
const QUICK_MODULES = ["syntax", "lint", "secrets", "codeQuality"];

/**
 * The modules this scan will run, every one "result pending". The engine reports every module together when it
 * finishes, so nothing here moves: no timer, no percentage, no bar, no row ticking to passed.
 */
export function PendingModules({ loading, scanResult, isComplete, isFailed, tier }: {
  loading: boolean; scanResult: ScanResult | null; isComplete: boolean; isFailed: boolean; tier: string;
}) {
  // A failed, expired or finished run has its own panels: a list of pending modules under them would read as still running.
  if (loading || isFailed || isComplete || scanResult?.status === "expired") return null;
  const names = tier === "quick" ? QUICK_MODULES : (REGISTRY_MODULES.modules as Array<{ name: string }>).map((m) => m.name);
  const rows: ModuleResult[] = names.map((name) => ({ name, status: "pending", checks: 0, issues: 0, duration: 0 }));
  return <ModuleRows modules={rows} pending />;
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
