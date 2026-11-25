"use client";

import { customerFailure, customerReason } from "@/app/lib/not-checked-copy";
import { customerApiError } from "@/app/lib/api-error";
import { moduleLabel } from "@/app/lib/module-label";
import { cutOfResponse } from "@/app/lib/scan-outcome";
import { useEffect, useState, useRef } from "react";
import Link from "next/link";
import FindingsPanel, { type Finding } from "@/app/components/FindingsPanel";
import ForensicFindingsTable, { forensicRowsFromModules } from "@/app/components/ForensicFindingsTable";
import { isForensicModule } from "@/app/lib/forensic-scan";
import { ScanFeedback } from "@/app/components/ScanFeedback";
import LiveScanTerminal from "@/app/components/LiveScanTerminal";
import REGISTRY_MODULES from "@/app/lib/mcp-remote-modules.json";
import { extractIssuesFromModules, type UnparseableIssue } from "@/app/lib/issue-extractor";
import { tierPrice } from "@/app/lib/format-price";
import { HOSTED_FULL_SCAN_MODULES } from "@/app/lib/module-count";
import { SalesGate } from "@/app/components/SalesGate";
import { useSalesGate } from "@/app/components/useSalesStatus";
import { refHeaders } from "@/app/lib/adoption-client";
import { decideScanLink, paramsFromSearch } from "./scan-link";
import { requestErrorMessage, timeoutSignal, TIMEOUT_MS } from "./fetch-timeout";
import {
  fixScopeSentence,
  formatDuration,
  isDelayed,
  lookupFailureKind,
  notAPassLine,
  type FixResult,
  type ModuleResult,
  type ScanResult,
  phaseOf,
  POLL_MS,
  isClean,
  notRunNames,
  toScanResult,
  type ScanPhase,
} from "./scan-state";
import NewScanLink from "@/app/components/NewScanLink";
import { FixAuthPanel } from "./FixAuthPanel";
import { UpgradeCards } from "./UpgradeCards";
import { ReportNote } from "@/app/components/report/VerdictHero";
import { ProgressBar, ResultSummary } from "./ScanResultPanels";
import { LookupFailed, ModuleRows, ScanHeader, ScanNotFound, WaitPanel } from "./ScanStatusPanels";
import { EndStatePanels, FixResultPanel } from "./ScanStatusOutcomes";
import "@/app/components/panel/panel.css";

const EMPTY_RESULT = { modules: [] as ModuleResult[], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 0 };

export default function ScanStatus() {
  const [scanResult, setScanResult] = useState<ScanResult | null>(null);
  // The server cannot know the query string, so the first paint must be a
  // neutral loading state, never "Scanning…" for a visitor with no scan at all
  // (Forbidden #4). Nothing below shows progress the server did not report.
  const [hydrated, setHydrated] = useState(false);
  // True when the link names no scan, or a scan id that does not exist.
  // Distinct from "failed": nothing ran, nothing was paid for.
  const [noScan, setNoScan] = useState(false);
  // A status read that failed or timed out: shown with a retry, never as a failed scan.
  const [lookupError, setLookupError] = useState<string | null>(null);
  // What the server said about a scan that has not finished (queued / running, how long it has waited).
  const [wait, setWait] = useState<{ phase: ScanPhase; ageSeconds: number | null } | null>(null);
  // True while this page is the one running the scan (one POST /api/scan/run, made by <LiveScanTerminal>).
  const [startRun, setStartRun] = useState(false);
  const [pollTick, setPollTick] = useState(0);
  useEffect(() => { setHydrated(true); }, []);
  const [elapsed, setElapsed] = useState(0);
  // The estimate shown while THIS page runs the scan (startRun): the engine reports every module together when it
  // finishes, so the rows are labelled estimates and never wear the pass mark. A scan the server reports as queued or
  // running shows the wait panel instead, with no percentage.
  const [animModules, setAnimModules] = useState<ModuleResult[]>([]);
  const [animIndex, setAnimIndex] = useState(0);
  const [fixing, setFixing] = useState(false);
  const [fixResult, setFixResult] = useState<FixResult | null>(null);
  const [fixError, setFixError] = useState("");
  // Customer-supplied GitHub PAT — used for THIS request only, never stored, never logged.
  const [customerPat, setCustomerPat] = useState("");
  const [showPatInput, setShowPatInput] = useState(false);
  // Probed via /api/auth/me on mount (reads the encrypted session cookie, returns the login if valid).
  const [signedInUser, setSignedInUser] = useState<{ login: string; email?: string } | null>(null);
  const [upgradingToFix, setUpgradingToFix] = useState(false);
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  // Paid prompts are shown only while sales are known to be open (fail-closed).
  const salesOpen = useSalesGate().state === "open";
  useEffect(() => {
    let cancelled = false;
    fetch("/api/auth/me?optional=1", { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled) return;
        if (data && typeof data.login === "string") {
          setSignedInUser({ login: data.login, email: data.email });
        }
      })
      .catch(() => { /* error-ok — not signed in — leave null */ });
    return () => { cancelled = true; };
  }, []);
  const startTimeRef = useRef(Date.now());
  const fixTriggered = useRef(false);
  // Set only when THIS page ran the scan: a revisit shows the stored result and never auto-starts a fix.
  const ranHere = useRef(false);

  const [params, setParams] = useState<{ id: string; repo: string; tier: string }>({ id: "", repo: "", tier: "quick" });

  // False until the URL has been read: the empty initial params above are
  // "unknown", not "no scan" (a paid redirect used to land on "No scan found").
  const [paramsRead, setParamsRead] = useState(false);

  useEffect(() => {
    setParams(paramsFromSearch(window.location.search));
    setParamsRead(true);
  }, []);

  const busy = !scanResult && !noScan && !lookupError && (startRun || wait !== null);

  // A clock while the scan is not finished: elapsed time, never a progress estimate.
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - startTimeRef.current) / 1000)), 1000);
    return () => clearInterval(t);
  }, [busy]);

  // Read the scan's real state. A link that names a session is ALWAYS looked up
  // first: a finished scan is shown from the stored result (GET /api/scan/status)
  // and never re-run or re-charged; a queued or running one is polled; only a
  // purchase with no scan begun is started (the run route claims it atomically).
  useEffect(() => {
    const decision = decideScanLink(params, paramsRead);
    if (decision === "waiting") return;
    if (decision === "none") {
      // No session id and no repo: nothing can ever start, so never show a progress state (Forbidden #4).
      setNoScan(true);
      return;
    }
    if (decision === "start") {
      setStartRun(true);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setLookupError(null);
    (async () => {
      try {
        const res = await fetch(`/api/scan/status?id=${encodeURIComponent(params.id)}`, { cache: "no-store", signal: timeoutSignal(TIMEOUT_MS.status) });
        const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (cancelled) return;
        if (!res.ok) {
          if (lookupFailureKind(res.status) === "no_scan") {
            setNoScan(true);
          } else {
            setLookupError(customerApiError(data, `The status lookup answered HTTP ${res.status}.`));
          }
          return;
        }
        const phase = phaseOf(data?.status);
        const repoUrl = typeof data?.repoUrl === "string" ? data.repoUrl : "";
        if (repoUrl) setParams((p) => ({ ...p, repo: repoUrl, tier: typeof data?.tier === "string" && data.tier ? data.tier : p.tier }));
        if (phase === "complete" || phase === "failed" || phase === "expired") {
          setWait(null);
          setScanResult(toScanResult<ModuleResult>(data as Record<string, unknown>, phase) as unknown as ScanResult);
        } else if (phase === "queued" || phase === "running") {
          setWait({ phase, ageSeconds: typeof data?.ageSeconds === "number" ? data.ageSeconds : null });
          timer = setTimeout(() => setPollTick((t) => t + 1), POLL_MS);
        } else if (phase === "awaiting_payment") {
          setWait(null);
          setScanResult({ ...EMPTY_RESULT, status: "expired", error: "Checkout was not completed for this link. No scan ran and nothing was charged." });
        } else if (phase === "not_started" && (repoUrl || params.repo)) {
          setWait(null);
          setStartRun(true);
        } else {
          setLookupError("The status lookup answered with something this page does not recognise, so it cannot say what state the scan is in.");
        }
      } catch (err) {
        if (!cancelled) setLookupError(requestErrorMessage(err, "The status lookup"));
      }
    })();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  // params.repo is read once, at the moment the URL has been read; later repo updates come from this lookup itself.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paramsRead, params.id, pollTick]);

  const formatTime = formatDuration;
  const estimating = startRun && !scanResult && Boolean(params.repo);

  // The in-progress module grid comes from the REAL registry (the hosted MCP manifest is generated from src/core/registry.js).
  useEffect(() => {
    if (!params.tier) return;
    const names = params.tier === "quick"
      ? ["syntax", "lint", "secrets", "codeQuality"]
      : (REGISTRY_MODULES.modules as Array<{ name: string }>).map((m) => m.name);
    setAnimModules(names.map((n) => ({ name: n, status: "pending" as const, checks: 0, issues: 0, duration: 0 })));
  }, [params.tier]);

  // Walk the estimate while this page's own run is in flight. Progress only: checks and duration stay 0 until the real
  // result arrives, and no row reads as passed (ModuleRows draws estimate rows as "result pending").
  useEffect(() => {
    if (!estimating || animModules.length === 0) return;
    const t = setInterval(() => {
      setAnimIndex((prev) => {
        const next = prev + 1;
        if (next >= animModules.length) return prev;
        setAnimModules((mods) => mods.map((m, i) => ({ ...m, status: i < next ? "passed" : i === next ? "running" : "pending" })));
        return next;
      });
    }, 1200);
    return () => clearInterval(t);
  }, [estimating, animModules.length]);

  async function runFix() {
    if (!scanResult || !params.repo) return;
    const { fixable: issues } = extractIssuesFromModules(scanResult.modules);
    if (issues.length === 0) {
      setFixError("No auto-fixable issues — these need manual review (config / infrastructure / architectural).");
      return;
    }
    setFixing(true);
    setFixResult(null);
    setFixError("");
    try {
      const res = await fetch("/api/scan/fix", {
        signal: timeoutSignal(TIMEOUT_MS.longRun),
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repoUrl: params.repo,
          // No issue text: the server fixes the findings of the scan this purchase paid for (stored).
          tier: params.tier || "full",
          sessionId: params.id,
          // The scanner gate's baseline and the file contents come from the stored scan and the server's own
          // repository read: nothing about findings or files is sent from the browser.
          // Optional one-shot PAT — server uses it ONLY for this request,
          // never stores. When empty, server falls back to the GitHub
          // App installation (if present) or the configured env token.
          ...(customerPat ? { customerPat } : {}),
        }),
      });
      const data = await res.json() as FixResult;
      setFixResult({ ...data, httpStatus: res.status });
    } catch (err) {
      setFixError(requestErrorMessage(err, "The fix run"));
    } finally {
      setFixing(false);
    }
  }

  async function handleUpgradeToFix(upgradeTier: string) {
    if (upgradingToFix || !params.repo) return;
    setUpgradingToFix(true);
    setUpgradeError(null);
    try {
      const res = await fetch("/api/checkout", {
        signal: timeoutSignal(TIMEOUT_MS.checkout),
        method: "POST",
        headers: { "Content-Type": "application/json", ...refHeaders() },
        body: JSON.stringify({ tier: upgradeTier, repoUrl: params.repo }),
      });
      const data = await res.json() as { checkoutUrl?: string; error?: string };
      if (data.checkoutUrl) {
        window.location.href = data.checkoutUrl;
      } else {
        // Say why (e.g. sales paused) instead of silently resetting the button.
        setUpgradeError(customerApiError(data, "Could not start checkout. Please try again."));
        setUpgradingToFix(false);
      }
    } catch (err) {
      setUpgradeError(requestErrorMessage(err, "Starting checkout"));
      setUpgradingToFix(false);
    }
  }

  // Auto-trigger the fix once a scan THIS PAGE RAN completes with fixable issues
  // — only for paid fix tiers (scan_fix / nuclear). A reload shows the stored
  // result and offers the button: a revisit never starts a fix by itself.
  useEffect(() => {
    if (fixTriggered.current || !ranHere.current) return;
    if (scanResult?.status !== "complete") return;
    if ((scanResult.totalIssues || 0) === 0) return;
    if (extractIssuesFromModules(scanResult.modules).fixable.length === 0) return;
    if (params.tier !== "scan_fix" && params.tier !== "nuclear") return;
    fixTriggered.current = true;
    runFix();
  }, [scanResult, params.tier]); // eslint-disable-line react-hooks/exhaustive-deps

  function rerunThisScan() {
    setScanResult(null);
    setWait(null);
    setLookupError(null);
    ranHere.current = true;
    startTimeRef.current = Date.now();
    setElapsed(0);
    setStartRun(true);
  }

  /** The terminal finished the run this page started. */
  function onRunComplete(raw: Record<string, unknown>) {
    const data = raw as unknown as ScanResult & { cached?: boolean };
    // The run route replays a finished purchase with no module rows (`cached`):
    // that is "already done", not a result. Read the stored rows instead.
    if (data && data.cached === true && (!data.modules || data.modules.length === 0) && params.id) {
      ranHere.current = false;
      setStartRun(false);
      setPollTick((t) => t + 1);
      return;
    }
    // A status the page cannot draw (pending, running, cancelled) is a failed result, never a bar stuck under "Scanning...".
    const knownStates = new Set(["complete", "failed", "expired"]);
    if (!data || !knownStates.has(data.status)) {
      setScanResult({
        status: "failed",
        modules: data?.modules || [],
        totalModules: data?.totalModules || 0,
        completedModules: data?.completedModules || 0,
        totalIssues: data?.totalIssues || 0,
        totalFixed: data?.totalFixed || 0,
        duration: data?.duration || 0,
        error: data?.error ? customerReason(data.error, undefined, "failed") : `Scan returned unexpected state: ${data?.status || "none"}`,
      });
    } else {
      setScanResult(data);
    }
    setStartRun(false);
  }

  const isComplete = scanResult?.status === "complete";
  const isFailed = scanResult?.status === "failed";
  // A run the time budget cut short is neither "Scan Complete" nor "All Clear":
  // it says what ran and what did not, and never reads as passed, whatever the count.
  const cut = isComplete ? cutOfResponse(scanResult) : null;
  const notRun = cut ? (scanResult?.engineMeta?.deferred ?? []).map((d) => d.module) : [];
  // Every module that did not run, and the ONE definition of "clean" every surface below reads.
  const notRunAll = isComplete ? notRunNames(scanResult) : [];
  const clean = isComplete && isClean({ totalIssues: scanResult?.totalIssues, modules: scanResult?.modules, notRun: notRunAll, cut: cut ? cut.status : null, checked: scanResult?.checked, gateStatus: scanResult?.engineMeta?.gateStatus });
  const isExpired = scanResult?.status === "expired";
  const loading = !hydrated || (!scanResult && !noScan && !lookupError && !busy);
  const fixableCount = scanResult ? extractIssuesFromModules(scanResult.modules).fixable.length : 0;
  const unparseable = scanResult ? extractIssuesFromModules(scanResult.modules).unparseable : [];
  const fixTier = params.tier === "scan_fix" || params.tier === "nuclear";
  const totalIssues = scanResult?.totalIssues || 0;
  const waitPhase = wait ? wait.phase : "starting";
  const displayProgress = scanResult ? 100 : Math.min(Math.round((animIndex / Math.max(animModules.length, 1)) * 95) + 5, 95);
  const delayed = isDelayed(wait?.phase ?? null, wait?.ageSeconds);
  if (noScan && !scanResult) return <ScanNotFound />;

  return (
    <main className="rp cp">
      <div className="cp-wrap" data-width={isComplete && totalIssues > 0 ? undefined : "narrow"}>
        <ScanHeader cut={cut} isComplete={isComplete} isExpired={isExpired} isFailed={isFailed} delayed={delayed} loading={loading} lookupError={lookupError} queued={wait?.phase === "queued"} repo={params.repo} tier={params.tier} notRun={notRun} notRunAll={notRunAll} clean={clean} scanResult={scanResult} />

        {lookupError && !scanResult && (
          <LookupFailed message={lookupError} onRetry={() => { setLookupError(null); setPollTick((t) => t + 1); }} />
        )}

        {/* Not finished — only what the server reported, never an invented percentage or module list */}
        {busy && !estimating && (
          <WaitPanel phase={waitPhase} ageSeconds={wait ? wait.ageSeconds : null} elapsed={elapsed} tier={params.tier} />
        )}

        {estimating && (
          <ProgressBar loading={loading} scanResult={scanResult} animIndex={animIndex} animModules={animModules} displayProgress={displayProgress} scanning={estimating} isComplete={isComplete} isFailed={isFailed} elapsed={elapsed} formatTime={(sec) => formatDuration(sec * 1000)} />
        )}

        {/* The run this page started: one POST /api/scan/run, made by the terminal */}
        {startRun && !scanResult && params.repo && (
          <div className="mb-8">
            <LiveScanTerminal
              repoUrl={params.repo}
              tier={params.tier}
              sessionId={params.id}
              onComplete={(raw) => { ranHere.current = true; onRunComplete(raw); }}
              onError={(err) => {
                setScanResult({ ...EMPTY_RESULT, status: "failed", error: err });
                setStartRun(false);
              }}
            />
          </div>
        )}

        {/* Module list — estimate rows while this page's run is in flight, then only rows the engine really reported */}
        {estimating && animModules.length > 0 && <ModuleRows modules={animModules} estimate />}
        {scanResult && scanResult.modules.length > 0 && !isFailed && !isExpired && <ModuleRows modules={scanResult.modules} />}

        {/* Completion section */}
        {isComplete && (
          <div className="rp-stack">
            <ResultSummary scanResult={scanResult} cut={cut} notRunAll={notRunAll} clean={clean} totalIssues={totalIssues} fixTier={fixTier} fixableCount={fixableCount} fixResult={fixResult} fixing={fixing} runFix={runFix} />

            {/* Forensic modules (forensicStub, errorSwallow) get their own table */}
            {scanResult && scanResult.modules.some((m) => isForensicModule(m.name)) && (
              <ForensicFindingsTable
                state={isFailed ? "failed" : isComplete ? "complete" : "scanning"}
                rows={forensicRowsFromModules(scanResult.modules)}
                error={scanResult.error ? customerFailure(scanResult.error) : undefined}
              />
            )}

            {/* Beautiful findings panel — severity, file:line, filter, search */}
            {scanResult && scanResult.modules.length > 0 && (
              <FindingsPanel
                modules={scanResult.modules}
                repoUrl={params.repo}
                tier={params.tier}
                onUpgradeToFix={salesOpen ? (_f: Finding) => handleUpgradeToFix("scan_fix") : undefined}
                scanId={params.id || undefined}
                notChecked={notRunAll}
                incomplete={totalIssues === 0 && !clean}
              />
            )}

            {/* One question, once per scan — a bad answer opens an issue on
                our side before it lands on a review site. */}
            <ScanFeedback surface="repo" scanId={params.id || null} tier={params.tier} contextKey={params.repo} />

            {/* Manual-review surfacing — findings whose file location couldn't
                be parsed go HERE rather than being silently dropped. */}
            {unparseable.length > 0 && (
              <section className="glass-card rp-card rp-panel" data-state="manual-review">
                <h2>
                  {unparseable.length} issue{unparseable.length > 1 ? "s" : ""} need manual review
                </h2>
                <p>
                  No file location could be parsed from the finding text — these
                  won&apos;t be in the auto-fix PR. Triage manually:
                </p>
                <ul className="rp-mods" style={{ maxHeight: 192, overflow: "auto" }}>
                  {unparseable.map((u: UnparseableIssue, i: number) => (
                    <li key={i} style={{ padding: "9px 0" }}>
                      <span className="name"><span style={{ color: "var(--ink-2)" }}>[{moduleLabel(u.module)}]</span> {u.detail}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {/* What's next — AI fix CTA. Only paid fix tiers (scan_fix / nuclear) get the fix button.
                Quick / Full are scan-only tiers; they see the upgrade card instead (when sales are open). */}
            {totalIssues > 0 && fixTier && (
              <section className="glass-card rp-card rp-panel" data-state="fix-offer">
                <h2>Or let GateTest fix it for you</h2>
                <p>
                  Skip the copy-paste — the fix engine reads each finding, generates the fix, re-validates against the scanner, writes a regression test, and opens a pull request on your repo. Included with your {params.tier === "nuclear" ? "Forensic Scan" : "Scan + Fix"} tier.
                </p>

                {!fixResult && !fixing && (
                  <>
                    <p data-fix-scope>{fixScopeSentence(totalIssues, fixableCount)}</p>
                    <div className="rp-acts-row">
                      {fixableCount > 0 && (
                        <button onClick={runFix} className="btn-primary rp-btn">
                          Fix {fixableCount} Issue{fixableCount > 1 ? "s" : ""} with AI
                        </button>
                      )}
                      <NewScanLink className="btn-secondary rp-btn">Scan Another Repo</NewScanLink>
                    </div>
                    <FixAuthPanel
                      repoUrl={params.repo}
                      signedInUser={signedInUser}
                      showPatInput={showPatInput}
                      setShowPatInput={setShowPatInput}
                      customerPat={customerPat}
                      setCustomerPat={setCustomerPat}
                    />
                  </>
                )}

                {fixing && (
                  <div className="rp-note" style={{ marginTop: 0 }} role="status" aria-busy="true">
                    <span className="rp-vb" data-mark="running" style={{ width: 18, height: 18 }} aria-hidden="true" />
                    <div>
                      <p><strong>The fix engine is reading your code and generating fixes…</strong></p>
                      <p>Typically 30&ndash;90 seconds. Each fix is re-scanned before commit.</p>
                    </div>
                  </div>
                )}

                {fixError && (
                  <p className="cp-msg mt-3" role="alert" data-tone="found"><span className="rp-ring" aria-hidden="true" /><span>{fixError}</span></p>
                )}

                <FixResultPanel fixResult={fixResult} runFix={runFix} fixing={fixing} />
              </section>
            )}

            {/* Upgrade offer for Quick / Full (scan-only tiers) — a paid prompt, shown only while sales are open. */}
            {upgradeError && (
              <ReportNote tone="found" role="alert">{upgradeError}</ReportNote>
            )}
            {totalIssues > 0 && (params.tier === "quick" || params.tier === "full") && (
              <UpgradeCards tier={params.tier} totalIssues={totalIssues} upgrading={upgradingToFix} onUpgrade={handleUpgradeToFix} />
            )}

            {(scanResult?.totalIssues || 0) === 0 && !cut && (
              <section className="glass-card rp-card rp-panel" data-state="next-step">
                <p>
                  {!clean
                    ? notAPassLine({ totalIssues: scanResult?.totalIssues, modules: scanResult?.modules ?? [], notRun: notRunAll })
                    : params.tier === "quick" ? "Passed the Quick Scan." : `Clean across the ${HOSTED_FULL_SCAN_MODULES}-module repository suite.`}
                  {clean && params.tier === "quick" && (
                    <SalesGate closed={null}>
                      {" "}Want to go deeper with the {HOSTED_FULL_SCAN_MODULES}-module Full Scan?
                    </SalesGate>
                  )}
                </p>
                <div className="rp-acts-row">
                  {params.tier === "quick" && (
                    <SalesGate closed={null}>
                      <button type="button" onClick={() => handleUpgradeToFix("full")} disabled={upgradingToFix} className="btn-primary rp-btn disabled:opacity-60">
                        Run Full Scan — {tierPrice("full")}
                      </button>
                    </SalesGate>
                  )}
                  <NewScanLink className="btn-secondary rp-btn">Scan Another Repo</NewScanLink>
                </div>
              </section>
            )}

            {/* Save & access later */}
            <p className="cp-foot !mt-2">
              Bookmark this page to revisit your results, or view all your scans at{" "}
              <Link href="/dashboard">My Scans</Link>. Scanned by GateTest &middot; gatetest.io
            </p>
          </div>
        )}

        <EndStatePanels isExpired={isExpired} isFailed={isFailed} scanResult={scanResult} params={params} onRerun={rerunThisScan} />

        {/* Scanning notice */}
        {busy && (
          <p className="cp-foot !mt-4">
            One-time payment per scan via Stripe.
          </p>
        )}
      </div>
    </main>
  );
}
