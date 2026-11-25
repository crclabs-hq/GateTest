"use client";

import Link from "next/link";
import { StateGlyph } from "@/app/components/StateGlyph";
import { ReportNote } from "@/app/components/report/VerdictHero";
import { moduleLabel } from "@/app/lib/module-label";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import { customerFailure, customerFixError, customerReason } from "@/app/lib/not-checked-copy";
import NewScanLink from "@/app/components/NewScanLink";
import { hasPaidSession, type FixResult, type ScanParams, type ScanResult } from "./scan-state";

/** The fix run's result: pull request opened, budget reached, or could not complete. */
export function FixResultPanel({ fixResult, fixing, runFix }: { fixResult: FixResult | null; fixing: boolean; runFix: () => void }) {
  if (!fixResult) return null;
  return (
    <div className="mt-5 rp-panel glass-card rp-card" data-fix-result={fixResult.prUrl ? "opened" : fixResult.httpStatus === 402 ? "budget" : "failed"}>
      {fixResult.prUrl ? (
        <>
          <p className="!mb-1" style={{ color: "var(--ink)", fontWeight: 600 }}>
            <StateGlyph state="pass" label={<>Pull request opened &mdash; {fixResult.issuesFixed} issue{(fixResult.issuesFixed || 0) > 1 ? "s" : ""} fixed across {fixResult.filesFixed} file{(fixResult.filesFixed || 0) > 1 ? "s" : ""}</>} />
          </p>
          <p>
            Fixes are on branch <code className="cp-mono">{fixResult.branch}</code>. Your main branch is unchanged until you merge.
          </p>
          {/* Budget-cap strip: partial success is still success. A quiet notice, never amber: the PR shipped, and the re-run is free. */}
          {fixResult.budget?.capReached && <ReportNote><p>{fixResult.budget.retry.message}</p></ReportNote>}
          <div className="rp-acts-row mt-4">
            <a href={fixResult.prUrl} target="_blank" rel="noopener noreferrer" className="btn-primary rp-btn">View pull request</a>
            <button onClick={runFix} className="btn-secondary rp-btn" disabled={fixing}>
              {fixResult.budget?.capReached ? "Run fix again" : "Re-fix"}
            </button>
          </div>
          {fixResult.errors && fixResult.errors.length > 0 && (
            <details className="mt-4 text-sm" style={{ color: "var(--ink-2)" }}>
              <summary className="cursor-pointer font-medium">{fixResult.errors.length} item{fixResult.errors.length > 1 ? "s" : ""} could not be auto-fixed</summary>
              <ul className="mt-2 space-y-1 pl-4 list-disc">
                {fixResult.errors.map((e, i) => <li key={i}>{customerFixError(e)}</li>)}
              </ul>
            </details>
          )}
        </>
      ) : fixResult.httpStatus === 402 ? (
        <>
          {/* Budget reached before anything shipped: informational, not a failure. */}
          <h2>Fix budget reached before a PR was ready</h2>
          <p>
            {fixResult.budget?.retry?.message || (fixResult.error ? customerReason(fixResult.error, undefined, "failed") : "") || "This run used its full AI budget before any fixes were ready to ship. Run the fix again from this page."}
          </p>
          <button onClick={runFix} className="btn-secondary rp-btn" disabled={fixing}>Run fix again</button>
        </>
      ) : (
        <div role="alert">
          <h2>{fixResult.error ? customerReason(fixResult.error, undefined, "failed") : fixResult.message || "Fix could not complete"}</h2>
          {fixResult.errors && fixResult.errors.length > 0 && (
            <ul className="mb-3 space-y-1 pl-4 list-disc" style={{ color: "var(--ink-2)", fontSize: 14 }}>
              {fixResult.errors.slice(0, 5).map((e, i) => <li key={i}>{customerFixError(e)}</li>)}
            </ul>
          )}
          <button onClick={runFix} className="btn-secondary rp-btn" disabled={fixing}>Try again</button>
        </div>
      )}
      {fixResult.state === "not_checked" && (
        <p className="mt-3">We could not read your scan just now. Nothing was run and you were not charged. Wait a moment, then choose Try again.</p>
      )}
      {fixResult.refusedFindings && fixResult.refusedFindings.length > 0 && (
        <div className="mt-3" style={{ fontSize: 13.5, color: "var(--ink-2)" }}>
          <p className="font-medium !mb-1">{fixResult.refusedFindings.length} selected item{fixResult.refusedFindings.length > 1 ? "s were" : " was"} not part of the scan you paid for, so {fixResult.refusedFindings.length > 1 ? "they were" : "it was"} skipped:</p>
          <ul className="mt-1 space-y-1 pl-4 list-disc break-words">
            {fixResult.refusedFindings.slice(0, 10).map((r, i) => (
              <li key={i}>{r.id ? r.id : `${r.file || "(no file)"}${r.line ? `:${r.line}` : ""}${r.module ? ` (${moduleLabel(r.module)})` : ""}`}</li>
            ))}
          </ul>
        </div>
      )}
      {fixResult.legacyIssueList && <p className="mt-2">{fixResult.legacyIssueList.message}</p>}
    </div>
  );
}

/** Session expired, or the scan failed: the next step for each. */
export function EndStatePanels({ isExpired, isFailed, scanResult, params, onRerun }: {
  isExpired: boolean; isFailed: boolean; scanResult: ScanResult | null; params: ScanParams; onRerun: () => void;
}) {
  return (
    <>
    {/* Session expired: checkout session cancelled before the scan started. Nothing ran. */}
    {isExpired && (
      <section className="glass-card rp-card cp-state" data-centered="" data-state="expired">
        <p className="cp-state-top"><StateGlyph state="notChecked" label="Nothing ran" /></p>
        <h2>{scanResult?.error ? customerFailure(scanResult.error) : "This checkout session expired."}</h2>
        <p>Checkout was not completed. Start a new scan when you&apos;re ready.</p>
        <div className="cp-acts"><NewScanLink className="btn-primary rp-btn">Start New Scan</NewScanLink></div>
      </section>
    )}

    {/* Failed: the scan ran but something went wrong. The customer has
        PAID: "Re-run" must re-run THIS session (idempotent on the same
        session id), never send them back to checkout, and "contact support"
        must be a link that carries the session id. */}
    {isFailed && (
      <section className="glass-card rp-card cp-state" data-centered="" data-state="failed" role="alert">
        <p className="cp-state-top"><StateGlyph state="failed" label="Failed to run" /></p>
        <h2>{scanResult?.error ? customerFailure(scanResult.error) : "Scan failed"}</h2>
        <p>
          {hasPaidSession(params.id)
            ? "Your payment is safe — a failed run is never charged twice. Re-run it now, or "
            : "Nothing was charged for this scan. Re-run it now, or "}
          <a
            href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(`Scan failed — session ${params.id || "unknown"}`)}&body=${encodeURIComponent(`Repo: ${params.repo || "?"}\nTier: ${params.tier || "?"}\nSession: ${params.id || "?"}\nError: ${scanResult?.error || "?"}`)}`}
          >
            email support with this session
          </a>
          {hasPaidSession(params.id) ? " for a manual re-run or a credit." : "."}
        </p>
        <div className="cp-acts">
          {params.repo && params.id ? (
            <button type="button" className="btn-primary rp-btn" onClick={onRerun}>Re-run this scan</button>
          ) : (
            <NewScanLink className="btn-primary rp-btn">Start a new scan</NewScanLink>
          )}
          <Link href="/" className="btn-secondary rp-btn">Back to GateTest</Link>
        </div>
      </section>
    )}
    </>
  );
}
