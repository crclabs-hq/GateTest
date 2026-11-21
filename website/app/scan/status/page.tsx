"use client";

import { notCheckedNotices } from "@/app/lib/scan-not-checked";
import { cutOfResponse } from "@/app/lib/scan-outcome";
import { useEffect, useState, useRef } from "react";
import Link from "next/link";
import FindingsPanel, { type Finding } from "@/app/components/FindingsPanel";
import ForensicFindingsTable, { forensicRowsFromModules } from "@/app/components/ForensicFindingsTable";
import { isForensicModule } from "@/app/lib/forensic-scan";
import { ScanFeedback } from "@/app/components/ScanFeedback";
import LiveScanTerminal from "@/app/components/LiveScanTerminal";
import { IconLock } from "@/app/components/v2/Icons";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import REGISTRY_MODULES from "@/app/lib/mcp-remote-modules.json";
import { extractIssuesFromModules, type UnparseableIssue } from "@/app/lib/issue-extractor";
import { TOTAL_MODULES, FULL_SCAN_MODULES } from "@/app/lib/module-count";
import { useSalesStatus } from "@/app/components/useSalesStatus";
import { refHeaders } from "@/app/lib/adoption-client";
import { decideScanLink, paramsFromSearch } from "./scan-link";

interface ModuleResult {
  name: string;
  status: "passed" | "failed" | "skipped" | "pending" | "running";
  checks: number;
  issues: number;
  duration: number;
  details?: string[];
  skipped?: string;
}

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

/** How many module names the partial-scan notice lists before "and N more". */
const NOT_RUN_LISTED = 12;

/** The notice when a cut response sent no sentence: names the module(s) that did not complete, else the time budget (GT-F.94: a crash is never blamed on the budget). */
function cutFallbackSentence(crashed: string[] | undefined): string {
  if (crashed && crashed.length > 0) {
    return `${crashed.slice(0, 3).join(", ")}${crashed.length > 3 ? `, and ${crashed.length - 3} more` : ""} did not complete — this is not a pass.`;
  }
  return "The scan was cut short by its time budget — this is not a pass.";
}

interface BudgetSummary {
  spentUsd: number;
  capUsd: number;
  capReached: boolean;
  capKind: "ai-budget" | "time" | "invocations" | null;
  filesFixed: number;
  filesRemaining: number;
  allHighSeverityCovered: boolean;
  retry: { kind: string; message: string };
}

interface FixResult {
  status: string;
  prUrl?: string;
  prNumber?: number;
  branch?: string;
  filesFixed?: number;
  issuesFixed?: number;
  message?: string;
  error?: string;
  errors?: string[];
  failedFiles?: Array<{ file: string; issues: string[]; reason: string }>;
  budget?: BudgetSummary;
  /** "not_checked" (503): the stored scan could not be read; nothing ran and nothing was charged. */
  state?: string;
  /** Selected findings that are not in the scan this purchase paid for (named, never silently dropped). */
  refusedFindings?: Array<{ id?: string; file?: string; line?: number; module?: string }>;
  legacyIssueList?: { ignoredClientText: boolean; message: string };
  /** HTTP status of the fix response — 402 = budget reached, nothing shipped (a free re-run, not a failure). */
  httpStatus?: number;
}

const MODULE_LABELS: Record<string, string> = {
  syntax: "Syntax validation",
  lint: "Linting checks",
  secrets: "Secret detection",
  codeQuality: "Code quality",
  security: "Security scan",
  accessibility: "Accessibility audit",
  seo: "SEO validation",
  links: "Link checking",
  compatibility: "Compatibility",
  dataIntegrity: "Data integrity",
  documentation: "Documentation",
  performance: "Performance",
  aiReview: "AI code review",
  fakeFixDetector: "Fake-fix detector",
  dependencyFreshness: "Dependency freshness",
  maliciousDeps: "Malicious deps (supply-chain)",
  licenses: "License compliance",
  iacSecurity: "IaC security (Docker/K8s/TF)",
  ciHardening: "CI/CD hardening",
  migrations: "SQL migration safety",
  authFlaws: "Auth flaws",
  flakyTests: "Flaky-test detector",
};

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
  const displayProgress = scanResult ? 100 : Math.min(Math.round((animIndex / Math.max(animModules.length, 1)) * 95) + 5, 95);

  if (noScan && !scanResult) {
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

  return (
    <main className="flex-1 bg-background px-6 py-12 sm:py-16">
      <div className={`${isComplete && (scanResult?.totalIssues || 0) > 0 ? "max-w-4xl" : "max-w-3xl"} mx-auto transition-all duration-300`}>
        {/* Header */}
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
        <div className="space-y-2 mb-8">
          {displayModules.map((mod) => {
            const label = MODULE_LABELS[mod.name] || mod.name;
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
                        <p key={i} className="text-xs text-amber-500 font-mono truncate">{d}</p>
                      ))}
                    </div>
                  )}
                  {mod.status === "skipped" && mod.skipped && (
                    <p className="mt-1 text-xs text-slate-500 truncate">{mod.skipped}</p>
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

                    {/* Authentication for fix-PR creation. Three paths, in
                        order of preference:
                          1. Signed in via GitHub OAuth — token used automatically
                          2. GateTest GitHub App installed on the repo — falls through
                          3. One-shot PAT pasted by the customer */}
                    <div className="mt-5 pt-5 border-t border-border/60">
                      {signedInUser ? (
                        <div className="rounded-lg bg-emerald-50 border border-emerald-200 p-3 flex items-start gap-2.5">
                          <span className="w-2 h-2 rounded-full bg-emerald-500 mt-1.5 shrink-0" aria-hidden />
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-semibold text-emerald-900">
                              Signed in as <code className="font-mono">{signedInUser.login}</code>
                            </p>
                            <p className="text-xs text-emerald-800/80 mt-0.5">
                              The fix PR will open on your repo using your GitHub OAuth token.
                              No PAT needed.
                            </p>
                          </div>
                        </div>
                      ) : !showPatInput ? (
                        <div className="space-y-2">
                          <p className="text-xs font-semibold text-foreground">
                            To get the auto-fix PR on your repo:
                          </p>
                          <div className="flex flex-col sm:flex-row gap-2">
                            <a
                              href={`/api/auth/github?next=${encodeURIComponent(typeof window !== "undefined" ? window.location.pathname + window.location.search : "/")}`}
                              className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 transition-opacity"
                            >
                              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
                                <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/>
                              </svg>
                              Sign in with GitHub
                            </a>
                            <button
                              type="button"
                              onClick={() => setShowPatInput(true)}
                              className="text-xs text-muted hover:text-foreground underline-offset-2 hover:underline sm:self-center"
                            >
                              or paste a one-shot PAT instead &rarr;
                            </button>
                          </div>
                          <p className="text-2xs text-muted">
                            Sign-in uses GitHub OAuth — we get a token scoped to your repos,
                            you stay in control. See <Link href="/trust" className="text-accent-light hover:underline">/trust</Link>.
                          </p>
                        </div>
                      ) : (
                        <div>
                          <label htmlFor="customer-pat" className="block text-xs font-semibold text-foreground mb-2">
                            GitHub Personal Access Token (one-shot &mdash; never stored)
                          </label>
                          <input
                            id="customer-pat"
                            type="password"
                            autoComplete="off"
                            spellCheck={false}
                            value={customerPat}
                            onChange={(e) => setCustomerPat(e.target.value.trim())}
                            placeholder="ghp_… or github_pat_…"
                            className="w-full px-3 py-2 rounded-lg border border-border bg-[var(--surface-solid)]text-sm font-mono"
                          />
                          <p className="text-2xs text-muted mt-2 leading-relaxed">
                            Used <strong>only for this one fix request</strong>, never persisted,
                            never logged. Generate one at{" "}
                            <a
                              href="https://github.com/settings/tokens/new?scopes=repo&description=GateTest+one-shot+fix"
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-accent-light hover:underline"
                            >
                              github.com/settings/tokens
                            </a>{" "}
                            (classic, scope <code>repo</code>) or{" "}
                            <a
                              href="https://github.com/settings/personal-access-tokens/new"
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-accent-light hover:underline"
                            >
                              fine-grained
                            </a>{" "}
                            (Contents: write + Pull requests: write, scoped to this one repo).
                            See <Link href="/trust" className="text-accent-light hover:underline">/trust</Link> for the privacy contract.
                          </p>
                        </div>
                      )}
                    </div>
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
                              {fixResult.errors.map((e, i) => <li key={i}>{e}</li>)}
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
                          {fixResult.budget?.retry?.message || fixResult.error || "This run used its full AI budget before any fixes were ready to ship. Run the fix again from this page."}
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
                        <p className="text-sm font-bold text-amber-800">{fixResult.error || fixResult.message || "Fix could not complete"}</p>
                        {fixResult.errors && fixResult.errors.length > 0 && (
                          <ul className="mt-2 text-xs text-amber-700 space-y-0.5">
                            {fixResult.errors.slice(0, 5).map((e, i) => <li key={i}>&rarr; {e}</li>)}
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
              <div className="p-6 rounded-xl border-2 border-accent/30 bg-gradient-to-br from-accent/10 via-accent/5 to-transparent relative overflow-hidden">
                {/* Subtle glow accent */}
                <div aria-hidden="true" className="absolute -top-24 -right-24 w-64 h-64 bg-accent/10 rounded-full blur-3xl pointer-events-none" />
                <div className="relative">
                  <h2 className="font-bold text-foreground mb-2 text-xl">
                    {scanResult?.totalIssues === 1 ? "Want this fixed automatically?" : `Want these ${scanResult?.totalIssues} issues fixed automatically?`}
                  </h2>
                  <p className="text-sm text-muted mb-5">
                    Your <span className="font-semibold">{params.tier === "quick" ? "Quick" : "Full"}</span> scan found them. Upgrade tiers and the fix engine reads each finding, writes the fix, generates a regression test, then opens a pull request on your repo.
                  </p>
                  <div className={`grid grid-cols-1 ${params.tier === "quick" ? "md:grid-cols-3" : "md:grid-cols-2"} gap-4`}>
                    {params.tier === "quick" && (
                      <button
                        type="button"
                        onClick={() => handleUpgradeToFix("full")}
                        disabled={upgradingToFix}
                        className="group p-5 rounded-lg border border-border bg-[var(--surface-solid)]hover:border-accent/40 hover:shadow-md transition-all text-left disabled:opacity-60"
                      >
                        <p className="text-xs uppercase tracking-wider text-muted/70 font-semibold mb-1">Step 1</p>
                        <p className="font-bold text-foreground mb-1 text-base">Full Scan &mdash; $99</p>
                        <p className="text-xs text-muted leading-relaxed">The {FULL_SCAN_MODULES}-module repository suite (of the {TOTAL_MODULES}-module engine) instead of 4. Same scan-only delivery, full coverage. You see every issue, then decide what to fix.</p>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleUpgradeToFix("scan_fix")}
                      disabled={upgradingToFix}
                      className="group relative p-5 rounded-lg border-2 border-accent bg-[var(--surface-solid)]hover:bg-accent/5 hover:shadow-lg transition-all text-left ring-2 ring-accent/20 disabled:opacity-60"
                    >
                      <div className="absolute -top-2.5 left-4 px-2 py-0.5 rounded-full bg-brand text-white text-2xs font-bold uppercase tracking-wider">
                        Most popular
                      </div>
                      <p className="text-xs uppercase tracking-wider text-accent font-semibold mb-1 mt-1">Recommended for you</p>
                      <p className="font-bold text-foreground mb-1 text-base">
                        {upgradingToFix ? "Redirecting to checkout…" : "Scan + Fix — $199"}
                      </p>
                      <p className="text-xs text-muted leading-relaxed">
                        Everything in Full <span className="font-semibold text-foreground">plus</span> the fix engine opens a PR with up to {scanResult?.totalIssues} fixes, regression tests, and pair-review. The auto-fix loop.
                      </p>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleUpgradeToFix("nuclear")}
                      disabled={upgradingToFix}
                      className="group p-5 rounded-lg border border-border bg-[var(--surface-solid)]hover:border-accent/40 hover:shadow-md transition-all text-left disabled:opacity-60"
                    >
                      <p className="text-xs uppercase tracking-wider text-muted/70 font-semibold mb-1">For CTOs</p>
                      <p className="font-bold text-foreground mb-1 text-base">Forensic Scan &mdash; $399</p>
                      <p className="text-xs text-muted leading-relaxed">Scan + Fix + per-finding AI diagnosis + attack-chain correlation + board-ready CISO executive summary.</p>
                    </button>
                  </div>
                  <p className="mt-5 text-xs text-muted text-center">
                    Per-scan payment via Stripe &middot; one-time, no subscription &middot; <span className="text-teal-700 font-medium">gets sharper with every scan</span>
                  </p>
                </div>
              </div>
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

        {/* Session expired — checkout session cancelled before scan started */}
        {isExpired && (
          <div className="text-center">
            <div className="p-5 rounded-xl bg-slate-50 border border-slate-200 mb-4">
              <p className="font-bold text-slate-700">{scanResult?.error || "This checkout session expired."}</p>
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
              <p className="font-bold text-amber-700">{scanResult?.error || "Scan failed"}</p>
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
                  onClick={() => {
                    setScanResult(null);
                    setScanning(true);
                    scanTriggered.current = false;
                    setAnimIndex(0);
                    startTimeRef.current = Date.now();
                  }}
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
