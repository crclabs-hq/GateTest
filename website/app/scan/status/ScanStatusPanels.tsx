"use client";

import Link from "next/link";
import { IconLock } from "@/app/components/v2/Icons";
import { StateGlyph, type GlyphState } from "@/app/components/StateGlyph";
import { VerdictHero, ReportNote, type TallyItem } from "@/app/components/report/VerdictHero";
import { failingModules, formatMs, moduleTally, type VerdictKind } from "@/app/components/report/report-logic";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import type { ScanCut } from "@/app/lib/scan-outcome";
import { notCheckedNotices } from "@/app/lib/scan-not-checked";
import { customerDetail, customerFailure, customerFixError, customerReason } from "@/app/lib/not-checked-copy";
import { moduleLabel } from "@/app/lib/module-label";
import { TIERS } from "@/app/lib/checkout-tiers";
import { NOT_RUN_LISTED, type FixResult, type ModuleResult, type ScanParams, type ScanResult } from "./scan-state";

/** The mark and word for one module row. A row from the animation is an estimate: it is never a pass. */
function rowMark(mod: ModuleResult, estimate: boolean): { glyph: GlyphState; word: string } {
  if (estimate) {
    if (mod.status === "running") return { glyph: "running", word: "running" };
    if (mod.status === "passed") return { glyph: "notChecked", word: "result pending" };
    return { glyph: "queued", word: "queued" };
  }
  if (mod.status === "passed") return { glyph: "pass", word: "passed" };
  if (mod.status === "failed") return { glyph: "blocking", word: `${mod.issues} issue${mod.issues === 1 ? "" : "s"}` };
  if (mod.status === "skipped") return { glyph: "notChecked", word: "not checked" };
  if (mod.status === "running") return { glyph: "running", word: "running" };
  return { glyph: "queued", word: "queued" };
}

/**
 * The module list: one ruled row per module in one glass card. While the scan
 * runs (`estimate`) the rows walk a timer, so none of them wears the pass orb;
 * once the result is in, each row is the engine's own answer.
 */
export function ModuleRows({ displayModules, estimate = false }: { displayModules: ModuleResult[]; estimate?: boolean }) {
  if (displayModules.length === 0) return null;
  return (
    <section className="glass-card rp-card mb-8" aria-label={estimate ? "Modules in this run" : "Checks that ran"} data-scanning-modules={estimate ? "" : undefined}>
      <div className="rp-tw" tabIndex={0} role="region" aria-label={estimate ? "Modules in this run, scrollable" : "Check results, scrollable"} style={{ marginTop: 0, maxHeight: estimate ? 420 : undefined, overflowY: estimate ? "auto" : undefined }}>
        <table className="rp-table">
          <thead>
            <tr>
              <th scope="col">Module</th>
              <th scope="col">{estimate ? "Estimate" : "Result"}</th>
              {!estimate && <th scope="col" className="num">Checks</th>}
              {!estimate && <th scope="col" className="num">Time</th>}
            </tr>
          </thead>
          <tbody>
            {displayModules.map((mod) => {
              const mark = rowMark(mod, estimate);
              return (
                <tr key={mod.name} data-module={mod.name}>
                  <th scope="row">
                    {moduleLabel(mod.name)}
                    {!estimate && mod.status === "failed" && mod.details && mod.details.length > 0 && (
                      <span className="rp-sub-row">
                        {mod.details.map((d, i) => <span key={i} style={{ display: "block" }}>{customerDetail(d)}</span>)}
                      </span>
                    )}
                    {!estimate && mod.status === "skipped" && mod.skipped && (
                      <span className="rp-sub-row">{customerReason(mod.skipped, mod.name)}</span>
                    )}
                  </th>
                  <td><StateGlyph state={mark.glyph} label={mark.word} /></td>
                  {!estimate && <td className="num">{mod.status === "skipped" ? "Not run" : mod.checks}</td>}
                  {!estimate && <td className="num">{mod.status === "skipped" ? "Not run" : formatMs(mod.duration)}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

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
              <li key={i}>{r.id ? r.id : `${r.file || "(no file)"}${r.line ? `:${r.line}` : ""}${r.module ? ` (${r.module})` : ""}`}</li>
            ))}
          </ul>
        </div>
      )}
      {fixResult.legacyIssueList && <p className="mt-2">{fixResult.legacyIssueList.message}</p>}
    </div>
  );
}

/** The link names no scan, or one that does not exist. */
export function ScanNotFound() {
  return (
    <main className="rp cp">
      <div className="cp-wrap" data-width="center">
        <section className="glass-card rp-card cp-state" data-centered="" data-testid="scan-not-found" data-state="missing">
          <p className="cp-state-top"><StateGlyph state="notChecked" label="No scan found" /></p>
          <h1>We couldn&apos;t find a scan for this link</h1>
          <p>
            This page needs a scan link, and the one you opened is missing or doesn&apos;t match any scan.
            Start a new scan to get a fresh link.
          </p>
          <div className="cp-acts">
            <Link href="/#pricing" className="btn-primary rp-btn">Start a scan</Link>
            <Link href="/" className="btn-secondary rp-btn">Back to GateTest</Link>
          </div>
        </section>
      </div>
    </main>
  );
}

function repoName(repo: string): string {
  return repo.replace(/^https?:\/\/(www\.)?(github|merjax|gluecron)\.com\//i, "").replace(/\.git$/, ""); // retired-ok: the old host name still serves repo URLs
}

function verdictOf(f: { cut: ScanCut | null; isComplete: boolean; isExpired: boolean; isFailed: boolean; issues: number }): VerdictKind {
  if (f.isComplete) return f.issues > 0 ? "found" : f.cut ? "notChecked" : "passed";
  if (f.isFailed) return "failed";
  if (f.isExpired) return "notChecked";
  return "running";
}

/** The header: the verdict mark and headline, the one sentence, fact chips, the tally, and the not-checked notices. */
export function ScanHeader({ cut, isComplete, isExpired, isFailed, loading, scanResult, params, notRun, elapsed = 0 }: {
  cut: ScanCut | null; isComplete: boolean; isExpired: boolean; isFailed: boolean; loading: boolean;
  scanResult: ScanResult | null; params: ScanParams; notRun: string[]; elapsed?: number;
}) {
  const issues = scanResult?.totalIssues || 0;
  const done = isComplete && scanResult ? scanResult : null;
  const word = cut ? (cut.status === "NOT_CHECKED" ? "Not checked" : "Partial scan") :
    isComplete ? "Scan Complete" :
    isExpired ? "Session Expired" :
    isFailed ? "Scan Failed" :
    loading ? "Loading scan" : "Scanning...";
  const title = isComplete ? (
    issues === 0
      ? (cut ? (cut.status === "NOT_CHECKED" ? "Not Checked" : "Partial Scan") : "All Clear")
      : `${issues} Issue${issues > 1 ? "s" : ""} Found${cut ? " (partial scan)" : ""}`
  ) : isExpired ? "Session Expired" :
     isFailed ? "Scan Failed" :
     loading ? "Loading your scan" : "Scanning...";

  const tierName = (TIERS as Record<string, { name?: string }>)[params.tier]?.name;
  const facts: string[] = [];
  if (done) {
    if (tierName) facts.push(tierName);
    facts.push(`${done.completedModules} modules`);
    const c = done.coverage;
    if (c && typeof c.filesAnalysed === "number") {
      facts.push(typeof c.filesInRepo === "number" && c.filesInRepo > c.filesAnalysed ? `${c.filesAnalysed} of ${c.filesInRepo} files` : `${c.filesAnalysed} files`);
    }
    if (c && typeof c.engine === "string" && c.engine) facts.push(`engine: ${c.engine}`);
    if (Number.isFinite(done.duration)) facts.push(formatMs(done.duration));
  }

  // The tally holds only figures the result carries; a source that was not read says so.
  let tally: TallyItem[] | undefined;
  if (done) {
    const t = moduleTally(done.modules);
    tally = [
      { label: "Issues found", value: issues, found: issues > 0 },
      { label: "Modules passed", value: t.passed },
      { label: "Modules with findings", value: t.failed },
      { label: "Not checked", value: t.notChecked + (done.partial?.deferred ?? 0) },
    ];
  } else if (!isFailed && !isExpired && !loading) {
    tally = [
      { label: "Issues found", value: null },
      { label: "Not checked", value: null },
      { label: "Elapsed", value: formatMs(elapsed * 1000) },
    ];
  }

  return (
    <VerdictHero
      kind={verdictOf({ cut, isComplete, isExpired, isFailed, issues })}
      title={title}
      crumb={<><Link href="/dashboard">My scans</Link>{params.repo && <> / <b>{repoName(params.repo)}</b></>} / {word}</>}
      lock={<><IconLock size={12} className="shrink-0" />Your source is held only while the scan runs and never stored; findings stay in your scan history.</>}
      facts={facts.length > 0 ? facts : undefined}
      tally={tally}
      foundIn={done ? failingModules(done.modules) : undefined}
    >
      {/* Not checked: a fallback engine or the file cap must never wear "All Clear" unqualified. */}
      {cut && (
        <ReportNote>
          <p><strong>{cut.status === "NOT_CHECKED" ? "Not checked" : "Partial scan"} — not a pass</strong></p>
          {cut.sentence && <p>{cut.sentence}</p>}
          {notRun.length > 0 && (
            <p data-not-run>
              Did not run: {notRun.slice(0, NOT_RUN_LISTED).join(", ")}{notRun.length > NOT_RUN_LISTED ? ` and ${notRun.length - NOT_RUN_LISTED} more` : ""}.
            </p>
          )}
          <p>
            Rerun the scan, or contact{" "}
            <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
          </p>
        </ReportNote>
      )}
      {scanResult?.ciFix && (
        <ReportNote data-ci-fix-not-checked>
          <p><strong>CI fix not checked</strong></p>
          <p>{scanResult.ciFix.sentence}</p>
        </ReportNote>
      )}
      {isComplete && notCheckedNotices(scanResult?.coverage).length > 0 && (
        <ReportNote>
          <p><strong>Not everything was checked</strong></p>
          <ul>
            {notCheckedNotices(scanResult?.coverage).map((line: string) => <li key={line}>{line}</li>)}
          </ul>
        </ReportNote>
      )}
    </VerdictHero>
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
        <div className="cp-acts"><Link href="/#pricing" className="btn-primary rp-btn">Start New Scan</Link></div>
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
          Your payment is safe — a failed run is never charged twice. Re-run it now, or{" "}
          <a
            href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(`Scan failed — session ${params.id || "unknown"}`)}&body=${encodeURIComponent(`Repo: ${params.repo || "?"}\nTier: ${params.tier || "?"}\nSession: ${params.id || "?"}\nError: ${scanResult?.error || "?"}`)}`}
          >
            email support with this session
          </a>{" "}
          for a manual re-run or a credit.
        </p>
        <div className="cp-acts">
          {params.repo && params.id ? (
            <button type="button" className="btn-primary rp-btn" onClick={onRerun}>Re-run this scan</button>
          ) : (
            <Link href="/#pricing" className="btn-primary rp-btn">Start a new scan</Link>
          )}
          <Link href="/" className="btn-secondary rp-btn">Back to GateTest</Link>
        </div>
      </section>
    )}
    </>
  );
}
