"use client";

import Link from "next/link";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import { TIERS } from "@/app/lib/checkout-tiers";
import { tierScopeLine } from "@/app/lib/scan-outcome";
import NewScanLink from "@/app/components/NewScanLink";
import { IconLock } from "@/app/components/v2/Icons";
import { notCheckedNotices } from "@/app/lib/scan-not-checked";
import { customerCrash, customerDetail, customerFailure, customerFixError, customerReason } from "@/app/lib/not-checked-copy";
import { moduleLabel } from "@/app/lib/module-label";
import { formatAge, formatDuration, hasPaidSession, headlineOf, isDelayed, NOT_RUN_LISTED, notRunReason, recordedBeforeStop, ranCount, repoSlugOf, type FixResult, type ModuleResult, type ScanPhase } from "./scan-state";

/** The link names no scan, or one that does not exist. Nothing ran, nothing was paid for. */
export function ScanNotFound() {
  return (
    <main className="flex-1 bg-background px-6 py-12 sm:py-16">
      <div className="max-w-3xl mx-auto text-center" data-testid="scan-not-found">
        <div className="inline-flex items-center gap-2 px-4 py-2 rounded-full text-sm font-medium mb-5 bg-[var(--surface-solid)] border border-border text-foreground">
          <span className="w-2 h-2 rounded-full bg-muted" aria-hidden />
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
          <NewScanLink className="btn-primary px-6 py-3 text-sm">Start a scan</NewScanLink>
          <Link href="/" className="px-6 py-3 text-sm rounded-xl border border-border text-foreground">Back to GateTest</Link>
        </div>
      </div>
    </main>
  );
}

/** The status read failed or timed out: say what, and offer the retry. */
export function LookupFailed({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" data-testid="scan-lookup-failed" className="mb-8 rounded-xl border border-border border-l-4 border-l-accent bg-[var(--surface-solid)] p-5 text-center">
      <p className="font-semibold text-foreground">We could not load this scan</p>
      <p className="mt-1 text-sm text-foreground">{message}</p>
      <p className="mt-1 text-xs text-muted">Nothing was re-run and nothing was charged. Your scan is unchanged.</p>
      <div className="mt-4 flex flex-wrap gap-3 justify-center">
        <button type="button" onClick={onRetry} className="btn-primary px-5 py-2.5 text-sm">Try again</button>
        <a className="px-5 py-2.5 text-sm rounded-xl border border-border text-foreground" href={`mailto:${SUPPORT_EMAIL}`}>Contact support</a>
      </div>
    </div>
  );
}

interface WaitPanelProps {
  phase: ScanPhase | "starting";
  ageSeconds: number | null;
  /** Seconds this page has been open: a clock, not a progress estimate. */
  elapsed: number;
  tier: string;
}

/**
 * A scan that has not finished. The engine reports every module together when it
 * is done, so there is no percentage and no module list here: only what the
 * server said (queued, running, how long it has waited) and a clock.
 */
export function WaitPanel({ phase, ageSeconds, elapsed, tier }: WaitPanelProps) {
  const delayed = isDelayed(phase === "starting" ? null : phase, ageSeconds);
  const waited = ageSeconds !== null ? formatAge(ageSeconds) : "";
  const heading = delayed ? "Still waiting for a worker" : phase === "queued" ? "Waiting for a worker" : phase === "running" ? "A worker is running this scan" : "Starting the scan";
  return (
    <div
      role="status"
      aria-busy="true"
      data-testid="scan-wait"
      data-phase={delayed ? "delayed" : phase}
      className={`mb-8 rounded-xl border p-5 ${delayed ? "border-dashed border-accent/60 bg-[var(--surface-solid)]" : "border-border bg-[var(--surface-solid)]"}`}
    >
      <div className="flex items-center gap-3">
        <span className="w-4 h-4 shrink-0 border-2 border-accent border-t-transparent rounded-full animate-spin" aria-hidden />
        <p className="font-semibold text-foreground">{heading}</p>
      </div>
      <div className="mt-3 h-1.5 w-full rounded-full bg-[var(--border)] overflow-hidden" aria-hidden>
        <div className="h-full w-full rounded-full bg-accent/40 animate-pulse" />
      </div>
      <p className="mt-3 text-sm text-foreground">
        {phase === "queued" && (delayed
          ? `This scan has been waiting for a worker for ${waited}. That is longer than usual; it is still in the queue and will run when a worker is free.`
          : `Waiting for a worker${waited ? ` for ${waited}` : ""}. The scan starts as soon as one is free.`)}
        {phase === "running" && "A worker is running this scan now."}
        {phase === "starting" && "Sending your repository to the engine."}
      </p>
      <p className="mt-1 text-xs text-muted">
        {tierScopeLine(tier, TIERS)}. The engine reports every module together when it finishes, so there is no per-module progress to show. This page checks again every few seconds{elapsed >= 10 ? ` (open for ${formatDuration(elapsed * 1000)})` : ""}.
      </p>
      {delayed && (
        <p className="mt-2 text-xs text-muted">
          You can close this page and come back to this link; the result will be here. If it is still waiting after a long while, contact{" "}
          <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
        </p>
      )}
    </div>
  );
}

const ROW_TONE: Record<string, { card: string; icon: string; glyph: string }> = {
  passed: { card: "bg-[var(--surface-solid)] border-border", icon: "bg-success/15 text-success", glyph: "✓" },
  failed: { card: "bg-[var(--surface-solid)] border-border border-l-4 border-l-accent", icon: "bg-foreground text-background", glyph: "!" },
  skipped: { card: "bg-[var(--surface-solid)] border-border border-dashed", icon: "bg-[var(--border)] text-muted", glyph: "–" },
};

/**
 * One row per module the engine really reported. Passed, found and not checked
 * are drawn differently by shape as well as colour; a module that did not run
 * is "Not checked", never a pass.
 */
export function ModuleRows({ modules }: { modules: ModuleResult[] }) {
  return (
    <div className="space-y-2 mb-8">
      {modules.map((row) => {
        // A module stamped `crashed` threw or timed out: it did not run to completion, whatever status it carries.
        const crashed = (row as { crashed?: unknown }).crashed;
        const gaveResult = !crashed && (row.status === "passed" || row.status === "failed" || row.status === "skipped");
        const mod = gaveResult ? row : { ...row, status: "skipped" as const, skipped: (crashed ? customerCrash(crashed) : notRunReason(row)) + recordedBeforeStop(row) };
        const tone = ROW_TONE[mod.status] ?? ROW_TONE.skipped;
        const label = moduleLabel(mod.name);
        const measured = mod.checks > 0 || mod.duration > 0;
        return (
          <div key={mod.name} className={`flex items-center gap-3 p-3 rounded-xl border ${tone.card}`}>
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 text-sm font-bold ${tone.icon}`} aria-hidden>
              {tone.glyph}
            </div>
            <div className="flex-1 min-w-0">
              <span className="font-medium text-sm text-foreground">{label}</span>
              {mod.status === "failed" && mod.details && mod.details.length > 0 && (
                <div className="mt-1 space-y-0.5">
                  {mod.details.map((d, i) => (
                    <p key={i} className="text-xs text-muted font-mono truncate">{customerDetail(d)}</p>
                  ))}
                </div>
              )}
              {mod.status === "skipped" && mod.skipped && (
                <p className="mt-1 text-xs text-muted truncate">{gaveResult ? customerReason(mod.skipped, mod.name) : mod.skipped}</p>
              )}
            </div>
            <div className="text-right shrink-0 text-xs">
              {mod.status === "passed" && (
                <span className="text-muted">{measured ? `${mod.checks} checks · ${formatDuration(mod.duration)}` : "Passed"}</span>
              )}
              {mod.status === "failed" && (
                <span className="font-semibold text-foreground">{mod.issues} issue{mod.issues === 1 ? "" : "s"}</span>
              )}
              {mod.status === "skipped" && <span className="font-semibold text-muted">NOT CHECKED</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface HeaderProps {
  cut: { status: "PARTIAL" | "NOT_CHECKED"; sentence: string | null } | null;
  isComplete: boolean;
  isExpired: boolean;
  isFailed: boolean;
  delayed: boolean;
  loading: boolean;
  lookupError: string | null;
  queued: boolean;
  repo: string;
  notRun: string[];
  /** Every module that did not run to completion (scan-state notRunNames). */
  notRunAll: string[];
  /** scan-state isClean: the one definition of a run that may say "All Clear". */
  clean: boolean;
  // The finished scan, as far as the header reads it.
  scanResult: { totalIssues?: number; modules?: unknown; coverage?: Parameters<typeof notCheckedNotices>[0]; ciFix?: { sentence: string } | null } | null;
}

/** The header: state chip, headline, repository, and the not-checked notices. */
export function ScanHeader({ cut, isComplete, isExpired, isFailed, delayed, loading, lookupError, queued, repo, notRun, notRunAll, clean, scanResult }: HeaderProps) {
  return (
    <div className="text-center mb-8">
      <div className="inline-flex items-center gap-2 px-4 py-2 rounded-full text-sm font-medium mb-5 bg-[var(--surface-solid)] border border-border text-foreground">
        <span className={`w-2 h-2 rounded-full ${
          cut ? "bg-muted" :
          isComplete ? "bg-success" :
          isExpired ? "bg-muted" :
          isFailed ? "bg-foreground" :
          lookupError ? "bg-foreground" :
          delayed ? "bg-accent animate-pulse" : "bg-accent animate-pulse"
        }`} aria-hidden />
        {cut ? (cut.status === "NOT_CHECKED" ? "Not checked" : "Partial scan") :
         isComplete ? ((scanResult?.totalIssues || 0) > 0 || clean ? "Scan Complete" : "Not fully checked") :
         isExpired ? "Session Expired" :
         isFailed ? "Scan Failed" :
         lookupError ? "Could not load" :
         delayed ? "Delayed" :
         queued ? "Queued" :
         loading ? "Loading scan" : "Scanning..."}
      </div>

      <h1 className="font-display text-3xl sm:text-4xl font-bold tracking-tight mb-3 text-foreground">
        {isComplete ? headlineOf({ totalIssues: scanResult?.totalIssues, clean, cut, ran: ranCount((scanResult as { modules?: { name: string }[] } | null)?.modules ?? [], notRunAll) }) :
          isExpired ? "This checkout did not finish" :
          isFailed ? `The scan of ${repoSlugOf(repo) || "this repository"} did not complete` :
          lookupError ? "We could not load this scan" :
          delayed ? "Taking longer than usual" :
          queued ? "Your scan is in line" :
          loading ? "Fetching your scan" : `Scanning ${repoSlugOf(repo) || "your repository"}`}
      </h1>

      {repo && (
        <p className="text-sm text-muted font-mono">{repo}</p>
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
      {isComplete && !cut && notRunAll.length > 0 && (
        <div role="status" data-skipped-modules className="mt-4 rounded-xl border border-border bg-[var(--surface-solid)] p-3 text-left text-sm text-foreground">
          <p className="font-semibold">Not every module ran</p>
          <p className="mt-1">
            {notRunAll.length} module{notRunAll.length === 1 ? "" : "s"} did not run, so the result below says nothing about {notRunAll.length === 1 ? "it" : "them"}:{" "}
            {notRunAll.slice(0, NOT_RUN_LISTED).join(", ")}{notRunAll.length > NOT_RUN_LISTED ? ` and ${notRunAll.length - NOT_RUN_LISTED} more` : ""}.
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
        <div role="status" className="mt-4 rounded-xl border border-dashed border-border bg-[var(--surface-solid)] p-3 text-left text-sm text-foreground">
          <p className="font-semibold">Not everything was checked</p>
          <ul className="mt-1 list-disc pl-5 space-y-1">
            {notCheckedNotices(scanResult?.coverage).map((line: string) => <li key={line}>{line}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

/** A fix run's result: pull request opened, budget reached, or could not complete. */
export function FixResultPanel({ fixResult, runFix, fixing }: { fixResult: FixResult | null; runFix: () => void; fixing: boolean }) {
  return (
    <>
    {fixResult && (
      <div className={`mt-3 p-4 rounded-lg border ${
        fixResult.prUrl
          ? "bg-success/10 border-success/30"
          : fixResult.httpStatus === 402
          ? "bg-[var(--surface-solid)] border-border"
          : "bg-[var(--surface-solid)] border-border border-l-4 border-l-accent"
      }`}>
        {fixResult.prUrl ? (
          <>
            <p className="text-sm font-bold text-foreground mb-1">
              ✓ Pull request opened &mdash; {fixResult.issuesFixed} issue{(fixResult.issuesFixed || 0) > 1 ? "s" : ""} fixed across {fixResult.filesFixed} file{(fixResult.filesFixed || 0) > 1 ? "s" : ""}
            </p>
            <p className="text-xs text-muted mb-3">
              Fixes are on branch <code className="font-mono">{fixResult.branch}</code>. Your main branch is unchanged until you merge.
            </p>
            {/* Budget-cap strip — partial success is still SUCCESS: the PR shipped, this says what is left and that the re-run is free. */}
            {fixResult.budget?.capReached && (
              <div className="mb-3 p-3 rounded-md bg-[var(--surface-solid)] border border-border">
                <p className="text-xs text-foreground">{fixResult.budget.retry.message}</p>
              </div>
            )}
            <div className="flex flex-col sm:flex-row gap-2">
              <a href={fixResult.prUrl} target="_blank" rel="noopener noreferrer" className="btn-primary px-5 py-2.5 text-sm text-center">
                View pull request &rarr;
              </a>
              <button onClick={runFix} className="btn-secondary px-5 py-2.5 text-sm text-center" disabled={fixing}>
                {fixResult.budget?.capReached ? "Run fix again" : "Re-fix"}
              </button>
            </div>
            {fixResult.errors && fixResult.errors.length > 0 && (
              <details className="mt-3 text-xs text-muted">
                <summary className="cursor-pointer font-medium">{fixResult.errors.length} item{fixResult.errors.length > 1 ? "s" : ""} could not be auto-fixed</summary>
                <ul className="mt-2 space-y-0.5 pl-3 list-disc">
                  {fixResult.errors.map((e: string, i: number) => <li key={i}>{customerFixError(e)}</li>)}
                </ul>
              </details>
            )}
          </>
        ) : fixResult.httpStatus === 402 ? (
          <>
            {/* Budget reached before anything shipped — informational, NOT a failure. */}
            <p className="text-sm font-bold text-foreground mb-1">Fix budget reached before a PR was ready</p>
            <p className="text-xs text-muted">
              {fixResult.budget?.retry?.message || (fixResult.error ? customerReason(fixResult.error, undefined, "failed") : "") || "This run used its full AI budget before any fixes were ready to ship. Run the fix again from this page."}
            </p>
            <button onClick={runFix} className="mt-3 btn-secondary px-4 py-2 text-sm" disabled={fixing}>Run fix again</button>
          </>
        ) : (
          <>
            <p className="text-sm font-bold text-foreground">{fixResult.error ? customerReason(fixResult.error, undefined, "failed") : fixResult.message || "Fix could not complete"}</p>
            {fixResult.errors && fixResult.errors.length > 0 && (
              <ul className="mt-2 text-xs text-muted space-y-0.5">
                {fixResult.errors.slice(0, 5).map((e: string, i: number) => <li key={i}>&rarr; {customerFixError(e)}</li>)}
              </ul>
            )}
            <button onClick={runFix} className="mt-3 btn-secondary px-4 py-2 text-sm" disabled={fixing}>Try again</button>
          </>
        )}
            {fixResult.state === "not_checked" && (
              <p className="mt-2 text-xs text-foreground">We could not read your scan just now. Nothing was run and you were not charged. Wait a moment, then choose Try again.</p>
            )}
            {fixResult.refusedFindings && fixResult.refusedFindings.length > 0 && (
              <div className="mt-3 text-xs text-foreground">
                <p className="font-medium">{fixResult.refusedFindings.length} selected item{fixResult.refusedFindings.length > 1 ? "s were" : " was"} not part of the scan you paid for, so {fixResult.refusedFindings.length > 1 ? "they were" : "it was"} skipped:</p>
                <ul className="mt-1 space-y-0.5 pl-3 list-disc break-words">
                  {fixResult.refusedFindings.slice(0, 10).map((r, i) => (
                    <li key={i}>{r.id ? r.id : `${r.file || "(no file)"}${r.line ? `:${r.line}` : ""}${r.module ? ` (${r.module})` : ""}`}</li>
                  ))}
                </ul>
              </div>
            )}
            {fixResult.legacyIssueList && (
              <p className="mt-2 text-xs text-muted">{fixResult.legacyIssueList.message}</p>
            )}
      </div>
    )}
    </>
  );
}

interface EndStateProps {
  isExpired: boolean;
  isFailed: boolean;
  error?: string;
  id: string;
  repo: string;
  tier: string;
  onRerun: () => void;
}

/** Session expired, or the scan failed: the next step for each. */
export function EndStatePanels({ isExpired, isFailed, error, id, repo, tier, onRerun }: EndStateProps) {
  return (
    <>
    {/* Session expired — checkout session cancelled before scan started */}
    {isExpired && (
      <div className="text-center">
        <div className="p-5 rounded-xl bg-[var(--surface-solid)] border border-border mb-4">
          <p className="font-bold text-foreground">{error ? customerFailure(error) : "This checkout session expired."}</p>
          <p className="text-sm text-muted mt-1">Checkout was not completed. Start a new scan when you&apos;re ready.</p>
        </div>
        <NewScanLink className="btn-primary px-6 py-3 text-sm">Start New Scan</NewScanLink>
      </div>
    )}

    {/* Failed — scan ran but something went wrong. A paid scan's "Try Again"
        re-runs THIS session (idempotent on the same session id), never sends
        the customer back to checkout. */}
    {isFailed && (
      <div className="text-center">
        <div className="p-5 rounded-xl bg-[var(--surface-solid)] border-border border-l-4 border-l-accent mb-4">
          <p className="font-bold text-foreground">{error ? customerFailure(error) : "Scan failed"}</p>
          <p className="text-sm text-muted mt-1">
            {hasPaidSession(id)
              ? "Your payment is safe — a failed run is never charged twice. Re-run it now, or "
              : "Nothing was charged for this scan. Re-run it now, or "}
            <a
              className="underline"
              href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(`Scan failed — session ${id || "unknown"}`)}&body=${encodeURIComponent(`Repo: ${repo || "?"}\nTier: ${tier || "?"}\nSession: ${id || "?"}\nError: ${error || "?"}`)}`}
            >
              email support with this session
            </a>
            {hasPaidSession(id) ? " for a manual re-run or a credit." : "."}
          </p>
        </div>
        <div className="flex flex-wrap gap-3 justify-center">
          {repo && id ? (
            <button type="button" className="btn-primary px-6 py-3 text-sm" onClick={onRerun}>
              Re-run this scan
            </button>
          ) : (
            <NewScanLink className="btn-primary px-6 py-3 text-sm">Start a new scan</NewScanLink>
          )}
          <Link href="/" className="px-6 py-3 text-sm rounded-xl border border-border text-foreground">Back to GateTest</Link>
        </div>
      </div>
    )}
    </>
  );
}
