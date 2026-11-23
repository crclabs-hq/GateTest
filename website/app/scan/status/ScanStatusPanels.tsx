"use client";

import Link from "next/link";
import { IconLock } from "@/app/components/v2/Icons";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import type { ScanCut } from "@/app/lib/scan-outcome";
import { notCheckedNotices } from "@/app/lib/scan-not-checked";
import { customerDetail, customerFailure, customerFixError, customerReason } from "@/app/lib/not-checked-copy";
import { moduleLabel } from "@/app/lib/module-label";
import { NOT_RUN_LISTED, type FixResult, type ModuleResult, type ScanResult } from "./scan-state";

type ScanParams = { id: string; repo: string; tier: string };

/** The module list: one card per module row (clean cards, not a terminal). */
export function ModuleRows({ displayModules }: { displayModules: ModuleResult[] }) {
  return (
    <div className="space-y-2 mb-8">
      {displayModules.map((mod) => {
        const label = moduleLabel(mod.name);
        return (
          <div key={mod.name}
            className={`flex items-center gap-3 p-3 rounded-xl border transition-all ${
              mod.status === "passed" ? "bg-[var(--surface-solid)] border-green-100" :
              mod.status === "failed" ? "bg-amber-50/50 border-amber-200" :
              mod.status === "running" ? "bg-amber-50/50 border-amber-200" :
              mod.status === "skipped" ? "bg-slate-50 border-slate-200" :
              "bg-surface-dark border-border opacity-50"
            } ${mod.status !== "pending" ? "slide-in" : ""}`}>

            {/* Status icon */}
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 text-sm font-bold ${
              mod.status === "passed" ? "bg-green-100 text-green-600" :
              mod.status === "failed" ? "bg-amber-100 text-amber-600" :
              mod.status === "running" ? "bg-amber-100 text-amber-600" :
              mod.status === "skipped" ? "bg-slate-100 text-slate-500" :
              "bg-surface-dark text-muted"
            }`}>
              {mod.status === "passed" ? "✓" :
               mod.status === "failed" ? "!" :
               mod.status === "skipped" ? "–" :
               mod.status === "running" ? <span className="w-3 h-3 border-2 border-amber-600 border-t-transparent rounded-full animate-spin" /> :
               "○"}
            </div>

            {/* Module name */}
            <div className="flex-1 min-w-0">
              <span className={`font-medium text-sm ${
                mod.status === "passed" ? "text-foreground" :
                mod.status === "failed" ? "text-amber-700" :
                mod.status === "running" ? "text-amber-700" :
                mod.status === "skipped" ? "text-slate-600" :
                "text-muted"
              }`}>{label}</span>

              {/* Issue details inline */}
              {mod.status === "failed" && mod.details && mod.details.length > 0 && (
                <div className="mt-1 space-y-0.5">
                  {mod.details.map((d, i) => (
                    <p key={i} className="text-xs text-amber-500 font-mono truncate">{customerDetail(d)}</p>
                  ))}
                </div>
              )}
              {mod.status === "skipped" && mod.skipped && (
                <p className="mt-1 text-xs text-slate-500 truncate">{customerReason(mod.skipped, mod.name)}</p>
              )}
            </div>

            {/* Right side info */}
            <div className="text-right shrink-0">
              {mod.status === "passed" && (
                <span className="text-xs text-muted">{mod.checks} checks &middot; {mod.duration}ms</span>
              )}
              {mod.status === "failed" && (
                <span className="text-xs font-semibold text-amber-600">{mod.issues} issue{mod.issues > 1 ? "s" : ""}</span>
              )}
              {mod.status === "skipped" && (
                <span className="text-xs font-semibold text-slate-500">SKIPPED</span>
              )}
              {mod.status === "running" && (
                <span className="text-xs text-amber-600 animate-pulse">scanning...</span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** The fix run's result: pull request opened, budget reached, or could not complete. */
export function FixResultPanel({ fixResult, fixing, runFix }: { fixResult: FixResult | null; fixing: boolean; runFix: () => void }) {
  return (
    <>
    {fixResult && (
      <div className={`mt-3 p-4 rounded-lg border ${
        fixResult.prUrl
          ? "bg-green-50 border-green-200"
          : fixResult.httpStatus === 402
          ? "bg-slate-50 border-slate-200"
          : "bg-amber-50 border-amber-200"
      }`}>
        {fixResult.prUrl ? (
          <>
            <p className="text-sm font-bold text-green-800 mb-1">
              ✓ Pull request opened &mdash; {fixResult.issuesFixed} issue{(fixResult.issuesFixed || 0) > 1 ? "s" : ""} fixed across {fixResult.filesFixed} file{(fixResult.filesFixed || 0) > 1 ? "s" : ""}
            </p>
            <p className="text-xs text-green-700 mb-3">
              Fixes are on branch <code className="font-mono">{fixResult.branch}</code>. Your main branch is unchanged until you merge.
            </p>
            {/* Budget-cap strip — partial success is still SUCCESS.
                Teal info strip, never amber: the PR shipped, the
                budget story explains what's left and that the
                re-run is free. */}
            {fixResult.budget?.capReached && (
              <div className="mb-3 p-3 rounded-md bg-teal-50 border border-teal-200">
                <p className="text-xs text-teal-900">{fixResult.budget.retry.message}</p>
              </div>
            )}
            <div className="flex flex-col sm:flex-row gap-2">
              <a
                href={fixResult.prUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn-primary px-5 py-2.5 text-sm text-center"
                style={{ background: "#059669" }}
              >
                View pull request &rarr;
              </a>
              <button
                onClick={runFix}
                className="btn-secondary px-5 py-2.5 text-sm text-center"
                disabled={fixing}
              >
                {fixResult.budget?.capReached ? "Run fix again" : "Re-fix"}
              </button>
            </div>
            {fixResult.errors && fixResult.errors.length > 0 && (
              <details className="mt-3 text-xs text-green-800/80">
                <summary className="cursor-pointer font-medium">{fixResult.errors.length} item{fixResult.errors.length > 1 ? "s" : ""} could not be auto-fixed</summary>
                <ul className="mt-2 space-y-0.5 pl-3 list-disc">
                  {fixResult.errors.map((e, i) => <li key={i}>{customerFixError(e)}</li>)}
                </ul>
              </details>
            )}
          </>
        ) : fixResult.httpStatus === 402 ? (
          <>
            {/* Budget reached before anything shipped — informational,
                NOT a failure. Amber stays reserved for true errors. */}
            <p className="text-sm font-bold text-slate-800 mb-1">Fix budget reached before a PR was ready</p>
            <p className="text-xs text-slate-600">
              {fixResult.budget?.retry?.message || (fixResult.error ? customerReason(fixResult.error, undefined, "failed") : "") || "This run used its full AI budget before any fixes were ready to ship. Run the fix again from this page."}
            </p>
            <button
              onClick={runFix}
              className="mt-3 btn-secondary px-4 py-2 text-sm"
              disabled={fixing}
            >
              Run fix again
            </button>
          </>
        ) : (
          <>
            <p className="text-sm font-bold text-amber-800">{fixResult.error ? customerReason(fixResult.error, undefined, "failed") : fixResult.message || "Fix could not complete"}</p>
            {fixResult.errors && fixResult.errors.length > 0 && (
              <ul className="mt-2 text-xs text-amber-700 space-y-0.5">
                {fixResult.errors.slice(0, 5).map((e, i) => <li key={i}>&rarr; {customerFixError(e)}</li>)}
              </ul>
            )}
            <button
              onClick={runFix}
              className="mt-3 btn-secondary px-4 py-2 text-sm"
              disabled={fixing}
            >
              Try again
            </button>
          </>

        )}
            {fixResult.state === "not_checked" && (
              <p className="mt-2 text-xs text-foreground">We could not read your scan just now. Nothing was run and you were not charged. Wait a moment, then choose Try again.</p>
            )}
            {fixResult.refusedFindings && fixResult.refusedFindings.length > 0 && (
              <div className="mt-3 text-xs text-slate-700">
                <p className="font-medium">{fixResult.refusedFindings.length} selected item{fixResult.refusedFindings.length > 1 ? "s were" : " was"} not part of the scan you paid for, so {fixResult.refusedFindings.length > 1 ? "they were" : "it was"} skipped:</p>
                <ul className="mt-1 space-y-0.5 pl-3 list-disc break-words">
                  {fixResult.refusedFindings.slice(0, 10).map((r, i) => (
                    <li key={i}>{r.id ? r.id : `${r.file || "(no file)"}${r.line ? `:${r.line}` : ""}${r.module ? ` (${r.module})` : ""}`}</li>
                  ))}
                </ul>
              </div>
            )}
            {fixResult.legacyIssueList && (
              <p className="mt-2 text-xs text-slate-600">{fixResult.legacyIssueList.message}</p>
            )}
      </div>
    )}
    </>
  );
}

/** The link names no scan, or one that does not exist. */
export function ScanNotFound() {
  return (
    <main className="flex-1 bg-background px-6 py-12 sm:py-16">
      <div className="max-w-3xl mx-auto text-center" data-testid="scan-not-found">
        <div className="inline-flex items-center gap-2 px-4 py-2 rounded-full text-sm font-medium mb-5 bg-slate-50 border border-slate-200 text-slate-700">
          <span className="w-2 h-2 rounded-full bg-slate-400" />
          No scan found
        </div>
        <h1 className="font-display text-3xl sm:text-4xl font-bold tracking-tight mb-3 text-foreground">
          We couldn&apos;t find a scan for this link
        </h1>
        <p className="text-sm text-muted mb-8">
          This page needs a scan link, and the one you opened is missing or doesn&apos;t match any scan.
          Start a new scan to get a fresh link.
        </p>
        <div className="flex flex-wrap gap-3 justify-center">
          <Link href="/#pricing" className="btn-primary px-6 py-3 text-sm">Start a scan</Link>
          <Link href="/" className="px-6 py-3 text-sm rounded-xl border border-border">Back to GateTest</Link>
        </div>
      </div>
    </main>
  );
}

/** The header: state chip, headline, repository, and the not-checked notices. */
export function ScanHeader({ cut, isComplete, isExpired, isFailed, loading, scanResult, params, notRun }: {
  cut: ScanCut | null; isComplete: boolean; isExpired: boolean; isFailed: boolean; loading: boolean;
  scanResult: ScanResult | null; params: ScanParams; notRun: string[];
}) {
  return (
    <div className="text-center mb-8">
      <div className={`inline-flex items-center gap-2 px-4 py-2 rounded-full text-sm font-medium mb-5 ${
        cut ? "bg-slate-50 border border-slate-200 text-slate-700" :
        isComplete ? "bg-green-50 border border-green-200 text-green-700" :
        isExpired ? "bg-slate-50 border border-slate-200 text-slate-700" :
        isFailed ? "bg-amber-50 border border-amber-200 text-amber-700" :
        "bg-amber-50 border border-amber-200 text-amber-700"
      }`}>
        <span className={`w-2 h-2 rounded-full ${
          cut ? "bg-slate-400" :
          isComplete ? "bg-green-500" :
          isExpired ? "bg-slate-400" :
          isFailed ? "bg-amber-500" : "bg-amber-500 animate-pulse"
        }`} />
        {cut ? (cut.status === "NOT_CHECKED" ? "Not checked" : "Partial scan") :
         isComplete ? "Scan Complete" :
         isExpired ? "Session Expired" :
         isFailed ? "Scan Failed" :
         loading ? "Loading scan" : "Scanning..."}
      </div>

      <h1 className="font-display text-3xl sm:text-4xl font-bold tracking-tight mb-3 text-foreground">
        {isComplete ? (
          (scanResult?.totalIssues || 0) === 0
            ? (cut ? (cut.status === "NOT_CHECKED" ? "Not Checked" : "Partial Scan") : "All Clear")
            : `${scanResult?.totalIssues} Issue${(scanResult?.totalIssues || 0) > 1 ? "s" : ""} Found${cut ? " (partial scan)" : ""}`
        ) : isExpired ? "Session Expired" :
           isFailed ? "Scan Failed" :
           loading ? "Loading your scan" : "Scanning..."}
      </h1>

      {params.repo && (
        <p className="text-sm text-muted font-mono">{params.repo}</p>
      )}
      <p className="mt-2 text-xs text-muted flex items-center justify-center gap-1.5">
        <IconLock size={12} className="shrink-0" />Your source is held only while the scan runs and never stored; findings stay in your scan history.
      </p>
      {/* Not checked — a fallback engine or the file cap must never wear "All Clear" unqualified. */}
      {cut && (
        <div role="status" className="mt-4 rounded-xl border border-border bg-[var(--surface-solid)] p-3 text-left text-sm text-foreground">
          <p className="font-semibold">{cut.status === "NOT_CHECKED" ? "Not checked" : "Partial scan"} — not a pass</p>
          {cut.sentence && <p className="mt-1">{cut.sentence}</p>}
          {notRun.length > 0 && (
            <p className="mt-1" data-not-run>
              Did not run: {notRun.slice(0, NOT_RUN_LISTED).join(", ")}{notRun.length > NOT_RUN_LISTED ? ` and ${notRun.length - NOT_RUN_LISTED} more` : ""}.
            </p>
          )}
          <p className="mt-1 text-muted">
            Rerun the scan, or contact{" "}
            <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
          </p>
        </div>
      )}
      {scanResult?.ciFix && (
        <div role="status" data-ci-fix-not-checked className="mt-4 rounded-xl border border-border bg-[var(--surface-solid)] p-3 text-left text-sm text-foreground">
          <p className="font-semibold">CI fix not checked</p>
          <p className="mt-1">{scanResult.ciFix.sentence}</p>
        </div>
      )}
      {isComplete && notCheckedNotices(scanResult?.coverage).length > 0 && (
        <div role="status" className="mt-4 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-left text-sm text-foreground">
          <p className="font-semibold">Not everything was checked</p>
          <ul className="mt-1 list-disc pl-5 space-y-1">
            {notCheckedNotices(scanResult?.coverage).map((line: string) => <li key={line}>{line}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Session expired, or the scan failed: the next step for each. */
export function EndStatePanels({ isExpired, isFailed, scanResult, params, onRerun }: {
  isExpired: boolean; isFailed: boolean; scanResult: ScanResult | null; params: ScanParams; onRerun: () => void;
}) {
  return (
    <>
    {/* Session expired — checkout session cancelled before scan started */}
    {isExpired && (
      <div className="text-center">
        <div className="p-5 rounded-xl bg-slate-50 border border-slate-200 mb-4">
          <p className="font-bold text-slate-700">{scanResult?.error ? customerFailure(scanResult.error) : "This checkout session expired."}</p>
          <p className="text-sm text-muted mt-1">Checkout was not completed. Start a new scan when you&apos;re ready.</p>
        </div>
        <Link href="/#pricing" className="btn-primary px-6 py-3 text-sm">Start New Scan</Link>
      </div>
    )}

    {/* Failed — scan ran but something went wrong. The customer has
        PAID: "Try Again" must re-run THIS session (idempotent on the
        same session id), never send them back to checkout, and
        "contact support" must be a link that carries the session id. */}
    {isFailed && (
      <div className="text-center">
        <div className="p-5 rounded-xl bg-amber-50 border border-amber-200 mb-4">
          <p className="font-bold text-amber-700">{scanResult?.error ? customerFailure(scanResult.error) : "Scan failed"}</p>
          <p className="text-sm text-muted mt-1">
            Your payment is safe — a failed run is never charged twice. Re-run it now, or{" "}
            <a
              className="underline"
              href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(`Scan failed — session ${params.id || "unknown"}`)}&body=${encodeURIComponent(`Repo: ${params.repo || "?"}\nTier: ${params.tier || "?"}\nSession: ${params.id || "?"}\nError: ${scanResult?.error || "?"}`)}`}
            >
              email support with this session
            </a>{" "}
            for a manual re-run or a credit.
          </p>
        </div>
        <div className="flex flex-wrap gap-3 justify-center">
          {params.repo && params.id ? (
            <button
              type="button"
              className="btn-primary px-6 py-3 text-sm"
              onClick={onRerun}
            >
              Re-run this scan
            </button>
          ) : (
            <Link href="/#pricing" className="btn-primary px-6 py-3 text-sm">Start a new scan</Link>
          )}
          <Link href="/" className="px-6 py-3 text-sm rounded-xl border border-border">Back to GateTest</Link>
        </div>
      </div>
    )}
    </>
  );
}
