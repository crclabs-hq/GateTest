"use client";

import Link from "next/link";
import { IconLock } from "@/app/components/v2/Icons";
import { StateGlyph, type GlyphState } from "@/app/components/StateGlyph";
import { VerdictHero, ReportNote, type TallyItem } from "@/app/components/report/VerdictHero";
import { failingModules, formatMs, moduleTally, type VerdictKind } from "@/app/components/report/report-logic";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import type { ScanCut } from "@/app/lib/scan-outcome";
import { notCheckedNotices } from "@/app/lib/scan-not-checked";
import { customerCrash, customerDetail, customerNotChecked, customerReason } from "@/app/lib/not-checked-copy";
import { moduleLabel } from "@/app/lib/module-label";
import { TIERS } from "@/app/lib/checkout-tiers";
import { tierScopeLine } from "@/app/lib/scan-outcome";
import NewScanLink from "@/app/components/NewScanLink";
import { formatAge, formatDuration, headlineOf, isDelayed, NOT_RUN_LISTED, notRunReason, ranCount, recordedBeforeStop, repoSlugOf, type ModuleResult, type ScanParams, type ScanPhase, type ScanResult } from "./scan-state";

/** The mark and word for one module row. A module whose result is not in yet is pending: never a pass, never a time-driven state. */
function rowMark(mod: ModuleResult, pending: boolean): { glyph: GlyphState; word: string } {
  if (pending) {
    // A row that claims "passed" before the engine has answered is still not a pass.
    if (mod.status === "passed") return { glyph: "notChecked", word: "result pending" };
    return { glyph: "queued", word: "result pending" };
  }
  if (mod.status === "passed") return mod.notChecked ? { glyph: "notChecked", word: "partly checked" } : { glyph: "pass", word: "passed" };
  if (mod.status === "failed") return { glyph: "blocking", word: `${mod.issues} issue${mod.issues === 1 ? "" : "s"}` };
  return { glyph: "notChecked", word: "not checked" };
}

/**
 * One ruled row per module in one glass card. Before the engine answers (`pending`) every row reads "result pending":
 * nothing is timed or animated, so none of them wears the pass orb; once the result is in, each row is the engine's own answer: passed, found
 * and not checked are drawn differently by shape as well as colour, and a module that did not run (skipped,
 * crashed, or a status this page does not know) is "not checked" with its reason, never a pass and never "0 issues".
 */
export function ModuleRows({ modules, pending = false }: { modules: ModuleResult[]; pending?: boolean }) {
  if (modules.length === 0) return null;
  return (
    <section className="glass-card rp-card mb-8" aria-label={pending ? "Modules in this run" : "Checks that ran"} data-scanning-modules={pending ? "" : undefined}>
      <div className="rp-tw" tabIndex={0} role="region" aria-label={pending ? "Modules in this run, scrollable" : "Check results, scrollable"} style={{ marginTop: 0, maxHeight: pending ? 420 : undefined, overflowY: pending ? "auto" : undefined }}>
        <table className="rp-table">
          <thead>
            <tr>
              <th scope="col">Module</th>
              <th scope="col">{pending ? "Result" : "Result"}</th>
              {!pending && <th scope="col" className="num">Checks</th>}
              {!pending && <th scope="col" className="num">Time</th>}
            </tr>
          </thead>
          <tbody>
            {modules.map((row) => {
              // A module stamped `crashed` threw or timed out: it did not run to completion, whatever status it carries.
              const crashed = !pending && (row as { crashed?: unknown }).crashed;
              const gaveResult = !crashed && (pending || row.status === "passed" || row.status === "failed" || row.status === "skipped");
              const mod: ModuleResult = gaveResult ? row : { ...row, status: "skipped", skipped: (crashed ? customerCrash(crashed) : notRunReason(row)) + recordedBeforeStop(row) };
              const mark = rowMark(mod, pending);
              return (
                <tr key={mod.name} data-module={mod.name}>
                  <th scope="row">
                    {moduleLabel(mod.name)}
                    {!pending && mod.status === "failed" && mod.details && mod.details.length > 0 && (
                      <span className="rp-sub-row">
                        {mod.details.map((d, i) => <span key={i} style={{ display: "block" }}>{customerDetail(d)}</span>)}
                      </span>
                    )}
                    {!pending && mod.status === "skipped" && mod.skipped && (
                      <span className="rp-sub-row">{gaveResult ? customerReason(mod.skipped, mod.name) : mod.skipped}</span>
                    )}
                    {!pending && gaveResult && mod.status !== "skipped" && typeof mod.notChecked === "string" && <span className="rp-sub-row">Not checked: {customerNotChecked(mod)}</span>}
                  </th>
                  <td><StateGlyph state={mark.glyph} label={mark.word} /></td>
                  {!pending && <td className="num">{mod.status === "skipped" ? "Not run" : mod.checks}</td>}
                  {!pending && <td className="num">{mod.status === "skipped" ? "Not run" : formatMs(mod.duration)}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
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
            <NewScanLink className="btn-primary rp-btn">Start a scan</NewScanLink>
            <Link href="/" className="btn-secondary rp-btn">Back to GateTest</Link>
          </div>
        </section>
      </div>
    </main>
  );
}

/** The status read failed or timed out: say what, and offer the retry. */
export function LookupFailed({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <section className="glass-card rp-card cp-state mb-8" data-centered="" data-state="lookup-failed" data-testid="scan-lookup-failed" role="alert">
      <p className="cp-state-top"><StateGlyph state="notChecked" label="Could not load" /></p>
      <h2>We could not load this scan</h2>
      <p>{message}</p>
      <p>Nothing was re-run and nothing was charged. Your scan is unchanged.</p>
      <div className="cp-acts">
        <button type="button" onClick={onRetry} className="btn-primary rp-btn">Try again</button>
        <a className="btn-secondary rp-btn" href={`mailto:${SUPPORT_EMAIL}`}>Contact support</a>
      </div>
    </section>
  );
}

interface WaitPanelProps {
  phase: ScanPhase | "starting";
  ageSeconds: number | null;
  /** Seconds this page has been open: a clock, not a progress pending. */
  elapsed: number;
  tier: string;
}

/**
 * A scan that has not finished. The engine reports every module together when it is done, so there is no
 * percentage and no module list here: only what the server said (queued, running, how long it has waited) and a clock.
 */
export function WaitPanel({ phase, ageSeconds, elapsed, tier }: WaitPanelProps) {
  const delayed = isDelayed(phase === "starting" ? null : phase, ageSeconds);
  const waited = ageSeconds !== null ? formatAge(ageSeconds) : "";
  const heading = delayed ? "Still waiting for a worker" : phase === "queued" ? "Waiting for a worker" : phase === "running" ? "A worker is running this scan" : "Starting the scan";
  return (
    <section className="glass-card rp-card rp-panel mb-8" role="status" aria-busy="true" data-testid="scan-wait" data-phase={delayed ? "delayed" : phase}>
      <p className="!mb-1" style={{ color: "var(--ink)", fontWeight: 600 }}>
        <StateGlyph state="running" label={heading} />
      </p>
      <p>
        {phase === "queued" && (delayed
          ? `This scan has been waiting for a worker for ${waited}. That is longer than usual; it is still in the queue and will run when a worker is free.`
          : `Waiting for a worker${waited ? ` for ${waited}` : ""}. The scan starts as soon as one is free.`)}
        {phase === "running" && "A worker is running this scan now."}
        {phase === "starting" && "Sending your repository to the engine."}
      </p>
      <p className="!mb-0">
        {tierScopeLine(tier, TIERS)}. The engine reports every module together when it finishes, so there is no per-module progress to show. This page checks again every few seconds{elapsed >= 10 ? ` (open for ${formatDuration(elapsed * 1000)})` : ""}.
      </p>
      {delayed && (
        <p className="!mt-2">
          You can close this page and come back to this link; the result will be here. If it is still waiting after a long while, contact{" "}
          <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
        </p>
      )}
    </section>
  );
}

function repoName(repo: string): string {
  return repo.replace(/^https?:\/\/(www\.)?(github|merjax|gluecron)\.com\//i, "").replace(/\.git$/, ""); // retired-ok: the old host name still serves repo URLs
}

function verdictOf(f: { cut: ScanCut | null; clean: boolean; isComplete: boolean; isExpired: boolean; isFailed: boolean; lookupError: boolean; issues: number }): VerdictKind {
  if (f.isComplete) return f.issues > 0 ? "found" : f.clean ? "passed" : "notChecked";
  if (f.isFailed) return "failed";
  if (f.isExpired || f.lookupError) return "notChecked";
  return "running";
}

interface HeaderProps {
  cut: ScanCut | null;
  isComplete: boolean;
  isExpired: boolean;
  isFailed: boolean;
  delayed: boolean;
  loading: boolean;
  lookupError: string | null;
  queued: boolean;
  repo: string;
  /** The tier the scan was bought as: names the plan in the fact chips. */
  tier?: string;
  notRun: string[];
  /** Every module that did not run to completion (scan-state notRunNames). */
  notRunAll: string[];
  /** scan-state isClean: the one definition of a run that may say "All Clear". */
  clean: boolean;
  scanResult: ScanResult | null;
}

/** The header: the verdict mark and headline, the one sentence, fact chips, the tally, and the not-checked notices. */
export function ScanHeader({ cut, isComplete, isExpired, isFailed, delayed, loading, lookupError, queued, repo, tier, notRun, notRunAll, clean, scanResult }: HeaderProps) {
  const issues = scanResult?.totalIssues || 0;
  const done = isComplete && scanResult ? scanResult : null;
  const word = cut ? (cut.status === "NOT_CHECKED" ? "Not checked" : "Partial scan") :
    isComplete ? (issues > 0 || clean ? "Scan Complete" : "Not fully checked") :
    isExpired ? "Session Expired" :
    isFailed ? "Scan Failed" :
    lookupError ? "Could not load" :
    delayed ? "Delayed" :
    queued ? "Queued" :
    loading ? "Loading scan" : "Scanning...";
  const slug = repoSlugOf(repo);
  const title = isComplete ? headlineOf({ totalIssues: scanResult?.totalIssues, clean, cut, ran: ranCount(scanResult?.modules ?? [], notRunAll) }) :
    isExpired ? "This checkout did not finish" :
    isFailed ? `The scan of ${slug || "this repository"} did not complete` :
    lookupError ? "We could not load this scan" :
    delayed ? "Taking longer than usual" :
    queued ? "Your scan is in line" :
    loading ? "Fetching your scan" : `Scanning ${slug || "your repository"}`;

  const tierName = (TIERS as Record<string, { name?: string }>)[tier ?? ""]?.name;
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
    // One definition of "did not run" (scan-state notRunNames): a crashed or unknown-status row is not a pass.
    const ranRows = done.modules.filter((m) => !notRunAll.includes(m.name));
    tally = [
      { label: "Issues found", value: issues, found: issues > 0 },
      { label: "Modules passed", value: ranRows.filter((m) => m.status === "passed").length },
      { label: "Modules with findings", value: t.failed },
      { label: "Not checked", value: notRunAll.length },
    ];
  }

  return (
    <VerdictHero
      kind={verdictOf({ cut, clean, isComplete, isExpired, isFailed, lookupError: Boolean(lookupError), issues })}
      title={title}
      crumb={<><Link href="/dashboard">My scans</Link>{repo && <> / <b>{repoName(repo)}</b></>} / {word}</>}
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
      {isComplete && !cut && notRunAll.length > 0 && (
        <ReportNote data-skipped-modules>
          <p><strong>Not every module finished its checks</strong></p>
          <p>
            {notRunAll.length} module{notRunAll.length === 1 ? "" : "s"} did not run or did not check everything, so the result below may be missing what {notRunAll.length === 1 ? "it" : "they"} would have found:{" "}
            {notRunAll.slice(0, NOT_RUN_LISTED).join(", ")}{notRunAll.length > NOT_RUN_LISTED ? ` and ${notRunAll.length - NOT_RUN_LISTED} more` : ""}.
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
