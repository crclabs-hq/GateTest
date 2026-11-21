"use client";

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
import { FULL_SCAN_MODULES } from "@/app/lib/module-count";
import { useSalesStatus } from "@/app/components/useSalesStatus";
import { refHeaders } from "@/app/lib/adoption-client";
import { decideScanLink, paramsFromSearch } from "./scan-link";
import { type FixResult, type ModuleResult } from "./scan-state";
import { ModuleRows, FixResultPanel, ScanNotFound, ScanHeader, EndStatePanels } from "./ScanStatusPanels";
import { FixAuthPanel } from "./FixAuthPanel";
import { UpgradeCards } from "./UpgradeCards";

interface FixableIssue {
  file: string;
  issue: string;
  module: string;
}

interface ScanResult {
  status: "complete" | "failed" | "expired";
  modules: ModuleResult[];
  totalModules: number;
  completedModules: number;
  totalIssues: number;
  totalFixed: number;
  duration: number;
  repoUrl?: string;
  tier?: string;
  error?: string;
  canRetry?: boolean;
  fixableIssues?: FixableIssue[];
  /** What the engine actually covered — /api/scan/run `coverage`. */
  coverage?: { filesAnalysed: number | null; filesInRepo: number | null; truncated: boolean; engine: string | null; licensedNotChecked?: { module: string; label: string; reason: string }[] };
  /** GT-3.12: the time budget cut the run, or (GT-F.94) a module did not complete and `partial.crashed` names it. `partial.sentence` is the one sentence every surface prints. */
  partial?: { status: "PARTIAL" | "NOT_CHECKED"; ran: number; intended: number; deferred: number; seconds: number | null; crashed?: string[]; sentence: string } | null;
  checked?: "full" | "partial" | "not_checked";
  /** GT-F.99: a CI fix that could not run for this repository (`ci_fix.not_checked`); absent when none. */
  ciFix?: { status: "not_checked"; sentence: string } | null;
  /** The engine's verdict and what the budget never started (`deferred[].module`): names the modules that did not run. */
  engineMeta?: { gateStatus?: string; deferred?: Array<{ module: string }> } | null;
}



/** The notice when a cut response sent no sentence: names the module(s) that did not complete, else the time budget (GT-F.94: a crash is never blamed on the budget). */
function cutFallbackSentence(crashed: string[] | undefined): string {
  if (crashed && crashed.length > 0) {
    return `${crashed.slice(0, 3).join(", ")}${crashed.length > 3 ? `, and ${crashed.length - 3} more` : ""} did not complete — this is not a pass.`;
  }
  return "The scan was cut short by its time budget — this is not a pass.";
}

export default function ScanStatus() {
  const [scanResult, setScanResult] = useState<ScanResult | null>(null);
  const [scanning, setScanning] = useState(true);
  // The server cannot know the query string, so the first paint used to be
  // "Scanning… Module 1 of 0 · 5%" for every visitor, including one with no
  // scan at all (Forbidden #4). Until the client has read the URL and either
  // found a repo or produced a result, show a neutral loading state instead.
  const [hydrated, setHydrated] = useState(false);
  // True when the link names no scan, or a scan id that does not exist.
  // Distinct from "failed": nothing ran, nothing was paid for.
  const [noScan, setNoScan] = useState(false);
  useEffect(() => { setHydrated(true); }, []);
  const [elapsed, setElapsed] = useState(0);
  const [animModules, setAnimModules] = useState<ModuleResult[]>([]);
  const [animIndex, setAnimIndex] = useState(0);
  const [fixing, setFixing] = useState(false);
  const [fixResult, setFixResult] = useState<FixResult | null>(null);
  const [fixError, setFixError] = useState("");
  // Customer-supplied GitHub PAT — used for THIS request only, never
  // stored, never logged. When the customer doesn't have our GitHub
  // App installed AND isn't logged in via OAuth, this is the no-friction
  // path to get a fix PR opened on their repo: paste token → run fix → PR.
  const [customerPat, setCustomerPat] = useState("");
  const [showPatInput, setShowPatInput] = useState(false);

  // Logged-in customer (GitHub OAuth). When set, the fix flow uses the
  // session's OAuth access token automatically — no PAT input needed.
  // Probed via /api/auth/me on mount (which reads the encrypted session
  // cookie and returns the GitHub login if valid).
  const [signedInUser, setSignedInUser] = useState<{ login: string; email?: string } | null>(null);
  const [upgradingToFix, setUpgradingToFix] = useState(false);
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  // Sales paused (lib/sales-pause.js): no upgrade offer for a plan we do not sell.
  const salesStatus = useSalesStatus();
  const salesPaused = Boolean(salesStatus && salesStatus.paused);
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
  const scanTriggered = useRef(false);
  const fixTriggered = useRef(false);

  const [params, setParams] = useState<{ id: string; repo: string; tier: string }>({ id: "", repo: "", tier: "quick" });

  // False until the URL has been read: the empty initial params above are
  // "unknown", not "no scan" (a paid redirect used to land on "No scan found").
  const [paramsRead, setParamsRead] = useState(false);

  useEffect(() => {
    setParams(paramsFromSearch(window.location.search));
    setParamsRead(true);
  }, []);

  // Timer
  useEffect(() => {
    if (!scanning) return;
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - startTimeRef.current) / 1000)), 500);
    return () => clearInterval(t);
  }, [scanning]);

  // Setup the in-progress module grid from the REAL registry (the hosted
  // MCP manifest is generated from src/core/registry.js). The previous list
  // hand-typed 22 names, 7 of which are not GateTest modules at all, and
  // showed "Module 3 of 22" for a full-engine scan (2026-08-18 audit).
  useEffect(() => {
    if (!params.tier) return;
    const names = params.tier === "quick"
      ? ["syntax", "lint", "secrets", "codeQuality"]
      : (REGISTRY_MODULES.modules as Array<{ name: string }>).map((m) => m.name);
    setAnimModules(names.map((n) => ({ name: n, status: "pending" as const, checks: 0, issues: 0, duration: 0 })));
  }, [params.tier]);

  // Animate modules
  useEffect(() => {
    if (!scanning || animModules.length === 0 || scanResult) return;
    const t = setInterval(() => {
      setAnimIndex((prev) => {
        const next = prev + 1;
        if (next >= animModules.length) return prev;
        // Progress only — checks/duration stay 0 until the real result
        // arrives; a fabricated "17 checks · 320ms" is a lie the customer
        // pays $99 to read.
        setAnimModules((mods) =>
          mods.map((m, i) => ({
            ...m,
            status: i < next ? "passed" : i === next ? "running" : "pending",
          }))
        );
        return next;
      });
    }, 1200);
    return () => clearInterval(t);
  }, [scanning, animModules.length, scanResult]);

  // Trigger scan
  useEffect(() => {
    if (scanTriggered.current) return;

    const decision = decideScanLink(params, paramsRead);
    if (decision === "waiting") return;

    if (decision === "lookup") {
      fetch(`/api/scan/status?id=${params.id}`)
        .then((res) => res.json())
        .then((data) => {
          if (data.repoUrl) {
            setParams((p) => ({ ...p, repo: data.repoUrl, tier: data.tier || p.tier }));
          } else if (typeof data.error === "string" && data.error.startsWith("Error:")) {
            // A lookup that itself broke (not "this id does not exist") is a real failure.
            setScanResult({ status: "failed", modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 0, error: "Could not load session" });
            setScanning(false);
          } else {
            // Unknown id: there is no scan behind this link — not a failed, paid run.
            setNoScan(true);
            setScanning(false);
          }
        })
        .catch(() => {
          setScanResult({ status: "failed", modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 0, error: "Could not load session" });
          setScanning(false);
        });
      return;
    }

    if (decision === "none") {
      // No session id and no repo: nothing can ever start, so never show a
      // progress bar (Bible Forbidden #4 — the page must not sit at 5%).
      setNoScan(true);
      setScanning(false);
      return;
    }
    // The scan is started by <LiveScanTerminal> (mounted below whenever
    // scanning && repo) — exactly ONE POST /api/scan/run. This page used to
    // fire its own POST as well, so two paid runs raced each other and the
    // second could re-charge on a session the first had not yet completed.
    scanTriggered.current = true;
  }, [params, paramsRead]);

  const formatTime = (s: number) => s >= 60 ? `${Math.floor(s / 60)}m ${(s % 60).toString().padStart(2, "0")}s` : `${s}s`;

  // Parse failed-module details into the {file, issue, module} shape that
  // /api/scan/fix expects. Delegates to the shared helper at
  // `website/app/lib/issue-extractor.ts` so the customer page and the admin
  // Command Center cannot drift apart again. The helper also returns a
  // separate `unparseable` list so findings without a parseable file
  // location are surfaced honestly to the customer instead of being
  // silently filtered out.
  function extractFixableIssues(modules: ModuleResult[]) {
    return extractIssuesFromModules(modules).fixable;
  }

  function extractUnparseableIssues(modules: ModuleResult[]): UnparseableIssue[] {
    return extractIssuesFromModules(modules).unparseable;
  }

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
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repoUrl: params.repo,
          issues,
          tier: params.tier || "full",
          sessionId: params.id,
          // Phase 1.2b — baseline findings from THIS scan, so the
          // cross-fix scanner gate diffs against what the customer
          // actually paid to have found (server hydrates the workspace
          // itself; sending file contents from the browser is wasteful).
          originalFindingsByModule: Object.fromEntries(
            scanResult.modules
              .filter((m) => (m.details || []).length > 0)
              .map((m) => [m.name, m.details as string[]])
          ),
          // Optional one-shot PAT — server uses it ONLY for this request,
          // never stores. When empty, server falls back to the GitHub
          // App installation (if present) or the configured env token.
          ...(customerPat ? { customerPat } : {}),
        }),
      });
      const data = await res.json() as FixResult;
      setFixResult({ ...data, httpStatus: res.status });
    } catch (err) {
      setFixError(err instanceof Error ? err.message : "Fix failed");
    } finally {
      setFixing(false);
    }
  }

  async function handleUpgradeToFix(upgradeTier: string) {
    if (upgradingToFix || !params.repo) return;
    setUpgradingToFix(true);
    try {
      const res = await fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...refHeaders() },
        body: JSON.stringify({ tier: upgradeTier, repoUrl: params.repo }),
      });
      const data = await res.json() as { checkoutUrl?: string; error?: string };
      if (data.checkoutUrl) {
        window.location.href = data.checkoutUrl;
      } else {
        // Say why (e.g. sales paused) instead of silently resetting the button.
        setUpgradeError(data.error || "Could not start checkout. Please try again.");
        setUpgradingToFix(false);
      }
    } catch {
      setUpgradingToFix(false);
    }
  }

  // Auto-trigger fix once the scan completes with fixable issues — ONLY
  // for paid fix-tiers (scan_fix / nuclear). Quick ($29) and Full ($99)
  // are scan-only tiers; their fix-phase is an upgrade, not an entitlement.
  // Auto-triggering for them gave away $199 Scan+Fix work for $29.
  useEffect(() => {
    if (fixTriggered.current) return;
    if (scanResult?.status !== "complete") return;
    if ((scanResult.totalIssues || 0) === 0) return;
    if (extractFixableIssues(scanResult.modules).length === 0) return;
    // Gate: only Scan+Fix ($199) and Forensic ($399) get the auto-fix.
    if (params.tier !== "scan_fix" && params.tier !== "nuclear") return;
    fixTriggered.current = true;
    runFix();
  }, [scanResult, params.tier]); // eslint-disable-line react-hooks/exhaustive-deps


  const isComplete = scanResult?.status === "complete";
  const isFailed = scanResult?.status === "failed";
  // A run the time budget cut short is neither "Scan Complete" nor "All Clear":
  // it says what ran and what did not, and never reads as passed, whatever the count.
  const cut = isComplete ? cutOfResponse(scanResult) : null;
  const notRun = cut ? (scanResult?.engineMeta?.deferred ?? []).map((d) => d.module) : [];
  const isExpired = scanResult?.status === "expired";
  const isEndState = isComplete || isFailed || isExpired;
  const loading = !hydrated || (!scanResult && !params.repo);
  const displayModules = scanResult ? scanResult.modules : animModules;
  const onRerun = () => {
    setScanResult(null);
    setScanning(true);
    scanTriggered.current = false;
    setAnimIndex(0);
    startTimeRef.current = Date.now();
  };
  const displayProgress = scanResult ? 100 : Math.min(Math.round((animIndex / Math.max(animModules.length, 1)) * 95) + 5, 95);

  if (noScan && !scanResult) return <ScanNotFound />;

  return (
    <main className="flex-1 bg-background px-6 py-12 sm:py-16">
      <div className={`${isComplete && (scanResult?.totalIssues || 0) > 0 ? "max-w-4xl" : "max-w-3xl"} mx-auto transition-all duration-300`}>
        <ScanHeader cut={cut} isComplete={isComplete} isExpired={isExpired} isFailed={isFailed} loading={loading} scanResult={scanResult} params={params} notRun={notRun} />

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

        {/* Live terminal — visible during scan */}
        {scanning && params.repo && (
          <div className="mb-8">
            <LiveScanTerminal
              repoUrl={params.repo}
              tier={params.tier}
              sessionId={params.id}
              onComplete={(raw) => {
                const data = raw as unknown as ScanResult;
                // Normalise any status the UI doesn't render (pending,
                // running, cancelled) into a failed result so the page never
                // sits at 100% under a "Scanning..." header.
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
                    error: data?.error || `Scan returned unexpected state: ${data?.status || "none"}`,
                  });
                } else {
                  setScanResult(data);
                }
                setScanning(false);
              }}
              onError={(err) => {
                setScanResult({
                  status: "failed",
                  modules: [],
                  totalModules: 0,
                  completedModules: 0,
                  totalIssues: 0,
                  totalFixed: 0,
                  duration: 0,
                  error: err,
                });
                setScanning(false);
              }}
            />
          </div>
        )}

        {/* Module list — clean cards, not terminal */}
        <ModuleRows displayModules={displayModules} />

        {/* Stats */}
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

        {/* Completion section */}
        {isComplete && (
          <div className="space-y-4">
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

            {/* Forensic modules (forensicStub, errorSwallow) get their own table */}
            {scanResult && scanResult.modules.some((m) => isForensicModule(m.name)) && (
              <ForensicFindingsTable
                state={isFailed ? "failed" : isComplete ? "complete" : "scanning"}
                rows={forensicRowsFromModules(scanResult.modules)}
                error={scanResult.error}
              />
            )}

            {/* Beautiful findings panel — severity, file:line, filter, search */}
            {scanResult && scanResult.modules.length > 0 && (
              <FindingsPanel
                modules={scanResult.modules}
                repoUrl={params.repo}
                tier={params.tier}
                onUpgradeToFix={(_f: Finding) => handleUpgradeToFix("scan_fix")}
                scanId={params.id || undefined}
              />
            )}

            {/* One question, once per scan — a bad answer opens an issue on
                our side before it lands on a review site. */}
            {isComplete && (
              <ScanFeedback surface="repo" scanId={params.id || null} tier={params.tier} contextKey={params.repo} />
            )}

            {/* Manual-review surfacing — findings whose file location couldn't
                be parsed go HERE rather than being silently dropped. The
                customer sees the honest delivery scope: what we will auto-fix
                vs. what they need to triage themselves. */}
            {scanResult && extractUnparseableIssues(scanResult.modules).length > 0 && (
              <div className="p-5 rounded-xl border border-slate-200 bg-slate-50">
                <h2 className="font-bold text-foreground mb-1">
                  {extractUnparseableIssues(scanResult.modules).length} issue
                  {extractUnparseableIssues(scanResult.modules).length > 1 ? "s" : ""} need manual review
                </h2>
                <p className="text-xs text-muted mb-3">
                  No file location could be parsed from the finding text — these
                  won&apos;t be in the auto-fix PR. Triage manually:
                </p>
                <ul className="space-y-1 text-xs font-mono text-slate-700 max-h-48 overflow-auto">
                  {extractUnparseableIssues(scanResult.modules).map((u, i) => (
                    <li key={i} className="truncate">
                      <span className="text-slate-500">[{u.module}]</span> {u.detail}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* What's next — AI fix CTA. Only paid fix-tiers (scan_fix /
                nuclear) get the "Fix with AI" button. Quick / Full are
                scan-only tiers; they see an upgrade card instead. */}
            {(scanResult?.totalIssues || 0) > 0 && (params.tier === "scan_fix" || params.tier === "nuclear") && (
              <div className="p-5 rounded-xl border border-border bg-[var(--surface-solid)]">
                <h2 className="font-bold text-foreground mb-2">Or let GateTest fix it for you</h2>
                <p className="text-sm text-muted mb-4">
                  Skip the copy-paste — the fix engine reads each finding, generates the fix, re-validates against the scanner, writes a regression test, and opens a pull request on your repo. Included with your {params.tier === "nuclear" ? "Forensic Scan" : "Scan + Fix"} tier.
                </p>

                {!fixResult && !fixing && (
                  <>
                    <div className="flex flex-col sm:flex-row gap-3">
                      <button
                        onClick={runFix}
                        className="btn-primary px-6 py-3 text-sm text-center"
                        style={{ background: "#059669" }}
                      >
                        Fix {scanResult?.totalIssues} Issue{(scanResult?.totalIssues || 0) > 1 ? "s" : ""} with AI
                      </button>
                      <Link href="/#pricing" className="btn-secondary px-6 py-3 text-sm text-center">
                        Scan Another Repo
                      </Link>
                    </div>

                    <FixAuthPanel signedInUser={signedInUser} showPatInput={showPatInput} setShowPatInput={setShowPatInput} customerPat={customerPat} setCustomerPat={setCustomerPat} />
                  </>
                )}

                {fixing && (
                  <div className="flex items-center gap-3 p-4 rounded-lg bg-amber-50 border border-amber-200">
                    <span className="w-4 h-4 border-2 border-amber-600 border-t-transparent rounded-full animate-spin" />
                    <div>
                      <p className="text-sm font-semibold text-amber-800">The fix engine is reading your code and generating fixes…</p>
                      <p className="text-xs text-amber-700 mt-0.5">Typically 30&ndash;90 seconds. Each fix is re-scanned before commit.</p>

                    </div>
                  </div>
                )}

                {fixError && (
                  <p className="mt-3 text-sm text-amber-700">{fixError}</p>
                )}

                <FixResultPanel fixResult={fixResult} fixing={fixing} runFix={runFix} />

              </div>
            )}

            {/* Upgrade carousel for Quick / Full customers (scan-only tiers).
                Dynamic personalised copy — pulls the actual issue count from
                this scan so the visitor sees "47 issues — Scan + Fix will
                fix up to ~47 of them in a PR" not generic feature copy. */}
            {upgradeError && (
              <p role="status" className="text-sm text-muted p-4 rounded-xl border border-border bg-[var(--surface-solid)]">{upgradeError}</p>
            )}
            {!salesPaused && (scanResult?.totalIssues || 0) > 0 && (params.tier === "quick" || params.tier === "full") && (
              <UpgradeCards scanResult={scanResult} params={params} upgradingToFix={upgradingToFix} handleUpgradeToFix={handleUpgradeToFix} />
            )}

            {(scanResult?.totalIssues || 0) === 0 && !cut && (
              <div className="p-5 rounded-xl border border-border bg-[var(--surface-solid)]text-center">
                <p className="text-sm text-muted mb-4">
                  {params.tier === "quick"
                    ? `Passed the Quick Scan. Want to go deeper with the ${FULL_SCAN_MODULES}-module Full Scan?`
                    : `Clean across the ${FULL_SCAN_MODULES}-module repository suite.`}

                </p>
                <div className="flex flex-col sm:flex-row gap-3 justify-center">
                  {params.tier === "quick" && (
                    <Link href="/#pricing" className="btn-primary px-6 py-3 text-sm text-center">
                      Run Full Scan — $99
                    </Link>
                  )}
                  <Link href="/#pricing" className="btn-secondary px-6 py-3 text-sm text-center">
                    Scan Another Repo
                  </Link>
                </div>
              </div>
            )}

            {/* Save & access later */}
            <div className="p-4 rounded-xl border border-border bg-background-alt text-center">
              <p className="text-sm text-muted">
                Bookmark this page to revisit your results, or view all your scans at{" "}
                <Link href="/dashboard" className="text-accent font-medium hover:underline">My Scans</Link>.
              </p>
            </div>

            {/* Branding */}
            <p className="text-center text-xs text-muted pt-2">
              Scanned by GateTest &middot; gatetest.io
            </p>
          </div>
        )}

        <EndStatePanels isExpired={isExpired} isFailed={isFailed} scanResult={scanResult} params={params} onRerun={onRerun} />

        {/* Scanning notice */}
        {scanning && !isEndState && (
          <p className="text-center text-xs text-muted mt-4">
            One-time payment per scan via Stripe.
          </p>
        )}
      </div>
    </main>
  );
}
