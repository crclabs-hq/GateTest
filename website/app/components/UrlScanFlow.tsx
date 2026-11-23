"use client";

/**
 * <UrlScanFlow> — paste-URL → scan → results, shared by /web and /wp.
 *
 * Sub-components live in sibling files to keep this orchestrator under the
 * file-length budget:
 *   - url-scan-flow-types.ts     — shared types + constants
 *   - url-scan-flow-cards.tsx    — HealthScore, Stat, Finding, Recommendation, Paywall
 *   - url-scan-flow-progress.tsx — LiveModule, Progress, RuntimePending tickers
 *   - url-scan-flow-export.tsx   — Copy-for-agent prompt formatter + button
 *   - url-scan-flow-sse.ts       — text/event-stream parser
 *
 * Design rules:
 *   - Bible: "the scan experience must be CINEMATIC." Module-by-module
 *     ticker, animated score reveal, staggered finding cards.
 *   - Findings are CLUSTERS (1 missing CSP header = 1 row).
 *   - Runtime status: hide entirely when "unavailable".
 *   - Paywall CTA appears below findings when preview === true.
 *
 * Accessibility: all interactive elements keyboard-focusable, aria-live
 * region for state changes, findings expand via <details>/<summary>.
 */

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type {
  Finding,
  ModuleProgress,
  Recommendation,
  RuntimeBlock,
  ScanResult,
  UrlScanFlowProps,
} from "./url-scan-flow-types";
import { SiteGradeCard } from "./SiteGradeCard";
import { customerScanError, customerSummary } from "../lib/not-checked-copy";
import { HealthScoreCard, NotCheckedLines, StatCard, FindingRow, RecommendationCard, PaywallCard, ModuleChecksCard } from "./url-scan-flow-cards";
import { SALES_PAUSED_LINE } from "@/app/lib/sales-pause";
import { resultCardPlan } from "@/app/wp/result-card-plan";
import { completenessForCard, explainScoreChange } from "@/app/lib/health-score";
import { PaymentNotChecked } from "@/app/components/PaymentNotChecked";
import { FreePreviewEnds } from "./url-scan-flow-paused";
import { pushPermalink, restoreShared } from "./url-scan-flow-share";
import { notCheckedBesideGrade, browserChecksMissing } from "@/app/lib/site-grade-coverage";
import siteStats from "../data/site-stats.json";
import { LiveModuleTicker, ProgressTicker, RuntimePending, RuntimeUnavailable } from "./url-scan-flow-progress";
import { CopyForAgentButton } from "./url-scan-flow-export";
import { ScanFeedback } from "./ScanFeedback";
import { consumeSseStream } from "./url-scan-flow-sse";
import { sseErrorReason } from "./sse-error-reason";

// Issue #648 item 3 — permalink + restore for /web (and /wp, which shares this component) results. The `?s=`
// link is the server-SIGNED result (lib/web-scan-share.js over the playground's signer); a result is restored only
// after POST /api/web/share has verified it. Before 2026-11-22 the link was unsigned base64 and rendered as typed.
// url-scan-flow-share.ts is the client half.

// Issue #658 item 2 — "why did the score move" needs SOMETHING to compare
// against. There's no server-side scanId-keyed history for /web scans (same
// gap item 3/#647 already accepted for the permalink), so the last scan's
// coverage numbers for THIS target URL are remembered client-side, same
// pattern/tradeoff as ScanFeedback.tsx's per-scan "already answered" memory.
// Per-viewer convenience only — never blocks rendering when storage is
// unavailable (private browsing, quota, SSR).
const COVERAGE_STORAGE_PREFIX = "gt_web_coverage:";

function loadPreviousCoverage(targetUrl: string): { totalModules?: number; checkedModules?: number; notCheckedModules?: string[]; score?: number; build?: string } | null {
  try {
    const raw = window.localStorage.getItem(COVERAGE_STORAGE_PREFIX + targetUrl);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null; // error-ok — storage blocked/unavailable; nothing to compare against
  }
}

function saveCoverage(targetUrl: string, result: ScanResult): void {
  try {
    window.localStorage.setItem(
      COVERAGE_STORAGE_PREFIX + targetUrl,
      JSON.stringify({
        totalModules: result.totalModules,
        checkedModules: result.checkedModules,
        notCheckedModules: result.notCheckedModules,
        // Issue #661 — score + engine build ride along so the NEXT scan of
        // this URL can tell a build-caused score move apart from a real
        // change on the customer's site, even when coverage is unchanged.
        score: result.healthScore?.score,
        build: result.build,
      })
    );
  } catch {
    /* error-ok — storage blocked; the explanation just won't be available next time */
  }
}

/** The scan route answered 503 {state:"not_checked"}: the payment lookup could not be made. Not an error, not "unpaid". */
class PaymentNotCheckedError extends Error {}

async function readNotChecked(res: Response): Promise<boolean> {
  if (res.status !== 503) return false;
  try { return (await res.clone().json())?.state === "not_checked"; } catch { return false; } // error-ok: an unreadable 503 is an ordinary failure
}

export function UrlScanFlow({ suite, endpoint, streamEndpoint, recommendEndpoint, placeholderUrl = "https://yoursite.com", brandLabel, initialUrl = "" }: UrlScanFlowProps) {
  type Phase = "idle" | "scanning" | "results" | "error" | "payment-not-checked";
  const [phase, setPhase] = useState<Phase>("idle");
  const [url, setUrl] = useState(initialUrl);
  const [result, setResult] = useState<ScanResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A shared link that did not verify: a plain notice, never a result.
  const [shareNotice, setShareNotice] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [liveModules, setLiveModules] = useState<ModuleProgress[]>([]);
  const [recommendation, setRecommendation] = useState<Recommendation | null>(null);
  // Issue #658 item 2 — "N checks added" / "M modules excluded" vs the last
  // scan of this same URL from this browser.
  const [scoreChangeNote, setScoreChangeNote] = useState<string | null>(null);
  const tickerRef = useRef<NodeJS.Timeout | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const recAbortRef = useRef<AbortController | null>(null);
  // Paid full-report unlock: after Stripe Checkout, the success_url returns
  // here as /web?session_id=cs_...&url=<target>. The sessionId rides on every
  // scan request; the server verifies payment_status=paid via
  // full-report-auth before lifting the paywall — nothing client-asserted.
  const sessionIdRef = useRef<string>("");
  const autoRanRef = useRef(false);

  // Debounced pre-scan recommendation fetch. Fires when URL looks valid
  // and hasn't changed for 600ms. Aborts any in-flight previous fetch.
  // Failures are silent — the card just doesn't appear.
  useEffect(() => {
    if (!recommendEndpoint || phase !== "idle") return;
    const trimmed = url.trim();
    if (!trimmed) { setRecommendation(null); return; }
    if (!/^https?:\/\/[^/\s.]+\.[^/\s]+/i.test(trimmed) && !/^[^/\s.]+\.[^/\s.]+/.test(trimmed)) {
      setRecommendation(null);
      return;
    }
    const timer = setTimeout(async () => {
      if (recAbortRef.current) recAbortRef.current.abort();
      const abort = new AbortController();
      recAbortRef.current = abort;
      try {
        const res = await fetch(recommendEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: trimmed }),
          signal: abort.signal,
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data?.recommendation) {
          setRecommendation(data as Recommendation);
        }
      } catch {
        /* error-ok — abort or network error — silent */
      }
    }, 600);
    return () => clearTimeout(timer);
  }, [url, recommendEndpoint, phase]);

  // Restore from a `?s=` permalink (item 3), or Stripe-return auto-run:
  // /web?session_id=cs_...&url=<target> lands here after a successful
  // full-report checkout — pick up both params, run the scan once with the
  // paid session attached. A permalink takes priority: it's a completed
  // result to render immediately, not a scan to (re-)run.
  useEffect(() => {
    if (autoRanRef.current) return;
    autoRanRef.current = true;
    const sp = new URLSearchParams(window.location.search);
    const shared = sp.get("s");
    if (shared) {
      // Never rendered from the link itself: only a server-verified result is shown.
      void restoreShared(shared, suite).then((r) => {
        if (r.ok) {
          setUrl(r.result.targetUrl || "");
          setResult(r.result);
          setPhase("results");
        } else {
          setShareNotice(r.notice);
          try { window.history.replaceState({}, "", window.location.pathname); } catch { /* error-ok — an unwritable history entry is not worth failing over */ }
        }
      });
      return;
    }
    // `?url=` alone is the home hero's hand-off (lib/hero-target.js): the
    // visitor already pressed Scan there, so the scan starts here too.
    const sid = (sp.get("session_id") || "").trim();
    const handedUrl = (sp.get("url") || "").trim();
    if (sid) sessionIdRef.current = sid;
    if (handedUrl) {
      setUrl(handedUrl);
      void startScan(handedUrl);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (phase === "scanning") {
      const start = Date.now();
      tickerRef.current = setInterval(() => {
        setElapsedSec((Date.now() - start) / 1000);
      }, 100);
    } else {
      if (tickerRef.current) clearInterval(tickerRef.current);
      tickerRef.current = null;
      setElapsedSec(0);
    }
    return () => {
      if (tickerRef.current) clearInterval(tickerRef.current);
    };
  }, [phase]);

  async function runStreaming(targetUrl: string, abort: AbortController) {
    if (!streamEndpoint) throw new Error("no-stream-endpoint");
    const res = await fetch(streamEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({ url: targetUrl, ...(sessionIdRef.current ? { sessionId: sessionIdRef.current } : {}) }),
      signal: abort.signal,
    });
    if (await readNotChecked(res)) throw new PaymentNotCheckedError();
    if (!res.ok) {
      let errMsg = `Scan failed (HTTP ${res.status})`;
      try {
        const j = await res.json();
        errMsg = j?.error || errMsg;
      } catch { /* error-ok — error body unreadable — the status alone is reported */ }
      throw new Error(errMsg);
    }

    let completed: ScanResult | null = null;
    await consumeSseStream(res, (event, data) => {
      if (event === "module:start") {
        const d = data as { module: string };
        setLiveModules((prev) => {
          const i = prev.findIndex((m) => m.name === d.module);
          if (i >= 0) {
            const copy = [...prev];
            copy[i] = { ...copy[i], state: "running" };
            return copy;
          }
          return [...prev, { name: d.module, state: "running" }];
        });
      } else if (event === "module:end") {
        // Issue #648 items 1-2: the server now says explicitly whether a
        // module was actually checked. A not-checked module gets its own
        // ticker state (never "done") and carries its own reason — never
        // the runtime-dispatch reason from a different part of the report.
        const d = data as { module: string; status?: "checked" | "not-checked"; errors?: number; warnings?: number; duration?: number; reason?: string; coveredByGrade?: boolean };
        setLiveModules((prev) => {
          const i = prev.findIndex((m) => m.name === d.module);
          const updated: ModuleProgress =
            d.status === "not-checked"
              ? { name: d.module, state: "not-checked", reason: d.reason, duration: d.duration, coveredByGrade: d.coveredByGrade }
              : { name: d.module, state: "done", errors: d.errors, warnings: d.warnings, duration: d.duration };
          if (i >= 0) {
            const copy = [...prev];
            copy[i] = updated;
            return copy;
          }
          return [...prev, updated];
        });
      } else if (event === "module:skip") {
        const d = data as { module: string };
        setLiveModules((prev) => {
          const i = prev.findIndex((m) => m.name === d.module);
          const updated: ModuleProgress = { name: d.module, state: "skipped" };
          if (i >= 0) {
            const copy = [...prev];
            copy[i] = updated;
            return copy;
          }
          return [...prev, updated];
        });
      } else if (event === "complete") {
        completed = data as ScanResult;
      } else if (event === "error") {
        throw new Error(sseErrorReason(data));
      }
    }, abort.signal);

    if (!completed) throw new Error("Scan stream closed without a complete event");
    return completed;
  }

  async function runNonStreaming(targetUrl: string): Promise<ScanResult> {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: targetUrl, ...(sessionIdRef.current ? { sessionId: sessionIdRef.current } : {}) }),
    });
    if (await readNotChecked(res)) throw new PaymentNotCheckedError();
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || "Scan failed. Please try a different URL.");
    return data as ScanResult;
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!url.trim()) return;
    await startScan(url.trim());
  }

  async function startScan(targetUrl: string) {
    setError(null);
    setLiveModules([]);
    setPhase("scanning");
    const abort = new AbortController();
    abortRef.current = abort;
    try {
      const data = streamEndpoint
        ? await runStreaming(targetUrl, abort)
        : await runNonStreaming(targetUrl);
      // Issue #658 item 2 — compare against the LAST scan of this exact
      // URL from this browser before overwriting the remembered coverage.
      const previousCoverage = loadPreviousCoverage(targetUrl);
      setScoreChangeNote(
        explainScoreChange(previousCoverage, {
          totalModules: data.totalModules,
          checkedModules: data.checkedModules,
          notCheckedModules: data.notCheckedModules,
          score: data.healthScore?.score,
          build: data.build,
        })
      );
      saveCoverage(targetUrl, data);
      setResult(data);
      setPhase("results");
      // Item 3 — a completed scan gets a URL immediately, not only on an
      // explicit "share" click, so reload/back never drops the report.
      pushPermalink(data);
    } catch (err) {
      if ((err as Error)?.name === "AbortError") {
        setPhase("idle");
        return;
      }
      if (err instanceof PaymentNotCheckedError) {
        setPhase("payment-not-checked");
        return;
      }
      setError(customerScanError(err instanceof Error ? err.message : "Network error — please try again."));
      setPhase("error");
    } finally {
      abortRef.current = null;
    }
  }

  function reset() {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setResult(null);
    setError(null);
    setLiveModules([]);
    setScoreChangeNote(null);
    setPhase("idle");
    setUrl("");
    // Drop a restored/pushed `?s=` permalink so "scan a different URL"
    // doesn't leave the old report's link sitting in the address bar.
    try {
      window.history.replaceState({}, "", window.location.pathname);
    } catch { /* error-ok — an unwritable history entry is not worth failing the reset over */ }
  }

  const [linkCopied, setLinkCopied] = useState(false);
  async function copyPermalink() {
    if (!result) return;
    const url = pushPermalink(result) || window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 2400);
    } catch {
      /* error-ok — clipboard denied; the address bar already carries the link */
    }
  }

  function applyRuntimePayload(payload: RuntimeBlock["payload"]) {
    if (!result || !payload || !Array.isArray(payload.findings)) return;
    const newFindings: Finding[] = payload.findings
      .filter((f) => f.passed === false && f.severity !== "info")
      .map((f) => ({
        severity: f.severity,
        title: f.message.slice(0, 100),
        body: f.message,
        module: "runtimeErrors",
        ruleKey: f.name,
        instanceCount: 1,
        highSignal: f.name.includes("csp-violation") || f.name.includes("page-error"),
      }));
    setResult({
      ...result,
      findings: [...result.findings, ...newFindings],
      runtime: { ...result.runtime!, status: "completed", checked: true, payload },
    });
  }

  // Queued but no signed callback within the deadline + grace: the runtime
  // pass did not run. Say so (callback-timeout) instead of spinning forever.
  function markRuntimeTimedOut() {
    setResult((prev) =>
      prev && prev.runtime?.status === "queued"
        ? { ...prev, runtime: { ...prev.runtime, status: "unavailable", reason: "callback-timeout", checked: false, pollUrl: null } }
        : prev
    );
  }

  const showRuntime = result?.runtime?.status === "queued" || result?.runtime?.status === "completed";
  // What the feedback row records as the tier: the free preview or the paid full report.
  const feedbackTier = result?.preview ? "preview" : "full-report";
  // What the shared result card may show: score/grade by verdict, paywall by the server state (result-card-plan.js).
  // A copy-link button only when there is a signed link to copy (no signing key on the box: no link, never an unsigned one).
  const canShare = Boolean(result?.reportUrl) || (typeof window !== "undefined" && new URLSearchParams(window.location.search).has("s"));
  const cardPlan = resultCardPlan(result as unknown as Parameters<typeof resultCardPlan>[0]);

  return (
    <div className="w-full">
      <form
        onSubmit={handleSubmit}
        className="flex flex-col sm:flex-row items-stretch justify-center gap-3 max-w-xl mx-auto"
      >
        <label className="sr-only" htmlFor="url-scan-input">Website URL to scan</label>
        <input
          id="url-scan-input"
          type="url"
          name="url"
          required
          autoComplete="off"
          spellCheck={false}
          placeholder={placeholderUrl}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          disabled={phase === "scanning"}
          className="flex-1 px-5 py-4 rounded-xl border border-border bg-background text-foreground placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent text-lg disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={phase === "scanning" || !url.trim()}
          className="px-8 py-4 rounded-xl bg-accent text-white font-semibold text-lg hover:bg-accent-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {phase === "scanning" ? "Scanning…" : "Scan my site"}
        </button>
      </form>

      {shareNotice && phase === "idle" && (
        <p role="status" className="mt-4 text-center text-sm text-foreground">{shareNotice}</p>
      )}

      {phase === "idle" && (
        <>
          {/* max-sm:pr-20: the support launcher (components/ChatWidget.tsx, 56px + 20px inset) sits at the bottom right of a phone; the caption keeps clear of it. */}
          <p className="text-center text-sm text-muted mt-6 max-sm:pr-20">
            {suite === "web" ? "Free preview — top 3 issues plus your website grade." : "Free preview — top 3 issues plus your Health Score."} No signup, no install.
          </p>
          {recommendation && <RecommendationCard rec={recommendation} />}
        </>
      )}

      {phase === "scanning" && (
        <div className="mt-10 max-w-2xl mx-auto">
          {streamEndpoint && liveModules.length > 0 ? (
            <LiveModuleTicker modules={liveModules} elapsedSec={elapsedSec} />
          ) : (
            <ProgressTicker suite={suite} elapsedSec={elapsedSec} />
          )}
        </div>
      )}

      {phase === "payment-not-checked" && (
        <PaymentNotChecked onRetry={() => void startScan(url.trim())} sessionId={sessionIdRef.current || undefined} />
      )}

      {phase === "error" && (
        <div className="mt-10 max-w-2xl mx-auto">
          <div className="rounded-2xl border border-rose-400/40 bg-rose-500/10 p-6 ring-1 ring-rose-400/20" role="alert">
            <h2 className="font-semibold text-rose-100 mb-1">We couldn&apos;t scan that URL</h2>
            <p className="text-sm text-rose-100/90">{error}</p>
            <button
              onClick={reset}
              className="mt-4 px-4 py-2 rounded-lg bg-rose-600 text-white font-medium hover:bg-rose-700 transition-colors"
            >
              Try a different URL
            </button>
          </div>
        </div>
      )}

      {phase === "results" && result && (
        <div className="mt-12 max-w-4xl mx-auto space-y-8 text-left">
          <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
            <p className="text-muted">
              Scanned <span className="font-mono text-foreground">{result.targetUrl}</span> in{" "}
              <span className="font-mono tabular-nums text-foreground">{(result.duration / 1000).toFixed(1)}s</span>
              {brandLabel && <span className="ml-2 text-muted">• {brandLabel}</span>}
            </p>
            <div className="flex items-center gap-4">
              {canShare && <button
                onClick={copyPermalink}
                className="text-accent hover:text-accent-hover font-medium transition-colors focus:outline-none focus-visible:underline"
              >
                {linkCopied ? "Link copied!" : "Copy link to this result"}
              </button>}
              <button
                onClick={reset}
                className="text-accent hover:text-accent-hover font-medium transition-colors focus:outline-none focus-visible:underline"
              >
                Scan a different URL →
              </button>
            </div>
          </div>

          {/* GT-D.9 — the A-F website grade; /wp scans and older shared results carry none. */}
          {result.siteGrade && (
            <SiteGradeCard
              siteGrade={result.siteGrade}
              targetUrl={result.targetUrl}
              scannedAt={result.scannedAt}
              getShareUrl={() => pushPermalink(result) || window.location.href}
            />
          )}

          {result.siteGrade ? (
            // ONE grade: the website grade above. The Health Score is not drawn beside it (two letters for one
            // scan disagreed, walk of 2026-11-21); what did not run is listed once, NOT CHECKED, minus what the grade measured itself.
            (() => {
              const beside = notCheckedBesideGrade(result.notCheckedReasons ?? [], result.siteGrade);
              if (beside.length === 0) return null;
              return (
                <section aria-label="Scan coverage" className="rounded-2xl border border-border bg-[var(--surface-solid)] p-5">
                  {browserChecksMissing(beside) && (
                    <p className="text-sm font-medium text-foreground">
                      This grade covers the four categories above. The browser checks (JavaScript errors, page rendering, interaction) were not run, so it is not a full check of your site.
                    </p>
                  )}
                  <NotCheckedLines notCheckedModules={beside.map((e) => e.module)} notCheckedReasons={beside} totalModules={result.totalModules} />
                </section>
              );
            })()
          ) : cardPlan.score === "hidden" ? (
            // Nothing could be checked: no number and no grade (a 100 / A here is a false pass).
            <section aria-label="Scan coverage" role="status" className="rounded-2xl border border-border bg-[var(--surface-solid)] p-6">
              <p className="text-base font-semibold text-foreground">{customerSummary(result.healthScore?.summary, result.notCheckedModules?.length ?? 0, result.totalModules ?? 0)}</p>
              <NotCheckedLines
                notCheckedModules={result.notCheckedModules}
                notCheckedReasons={result.notCheckedReasons}
                totalModules={result.totalModules}
              />
            </section>
          ) : (
            <>
              {cardPlan.score === "covered_only" && (
                <p className="text-xs font-medium text-foreground">This score covers only the modules that could be checked.</p>
              )}
              <HealthScoreCard
                {...result.healthScore}
                notCheckedModules={result.notCheckedModules}
                notCheckedReasons={result.notCheckedReasons}
                totalModules={result.totalModules}
                scoreChangeNote={scoreChangeNote}
              />
            </>
          )}

          {(() => {
            // When no check ran, zero would read as clean: show a dash instead.
            const none = completenessForCard({ completeness: result.healthScore?.completeness, notCheckedModules: result.notCheckedModules, totalModules: result.totalModules }).state === "none";
            const n = (v: number) => (none ? "\u2014" : v);
            return (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                <StatCard label="Errors" value={n(result.errorCount)} accent={none ? "muted" : "rose"} />
                <StatCard label="Warnings" value={n(result.warningCount)} accent={none ? "muted" : "amber"} />
                <StatCard label="Root causes" value={n(result.totalClusters)} accent={none ? "muted" : "teal"} hint="Findings grouped by what to fix" />
                <StatCard label="Findings" value={n(result.totalFindings)} accent={none ? "muted" : "slate"} />
              </div>
            );
          })()}

          {showRuntime && result.runtime?.status === "queued" && result.runtime.pollUrl && (
            <RuntimePending
              pollUrl={result.runtime.pollUrl}
              timeoutSec={result.runtime.timeoutSec}
              onComplete={applyRuntimePayload}
              onTimeout={markRuntimeTimedOut}
            />
          )}

          {/* The advertised browser pass did not run (not configured, refused,
              or never called back). Say so — a report that silently omits a
              whole layer reads as a clean bill of health. */}
          {result.runtime?.status === "unavailable" && (
            <RuntimeUnavailable reason={result.runtime.reason} />
          )}

          {/* Issue #648 item 4 — free regardless of `result.preview`: check
              NAMES are not the paid part, only the fix guidance below is. */}
          <ModuleChecksCard moduleChecks={result.moduleChecks} titles={Object.fromEntries(result.findings.map((f) => [f.ruleKey, f.title]))} />

          {result.findings.length > 0 ? (
            <div>
              <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
                <div>
                  <h2 className="text-xl font-bold">
                    {result.preview ? "Top issues — free preview" : "Every issue found"}
                  </h2>
                  <p className="text-sm text-muted mt-1">
                    Click any row for plain-language detail and fix guidance.
                  </p>
                </div>
              </div>
              <div className="space-y-3">
                {result.findings.map((f, i) => (
                  <FindingRow key={`${f.ruleKey}-${i}`} finding={f} index={i} scanId={result.scanId} tier={feedbackTier} />
                ))}
              </div>

              <div className="mt-6">
                <CopyForAgentButton result={result} />
              </div>
            </div>
          ) : completenessForCard({ completeness: result.healthScore?.completeness, notCheckedModules: result.notCheckedModules, totalModules: result.totalModules }).state === "none" ? (
            // Nothing ran: there is no "no issues" to report, and a green card would be a false pass.
            <div className="rounded-2xl border border-border bg-[var(--surface-solid)] p-6 text-center">
              <p className="text-foreground font-semibold">Nothing was checked, so there is nothing to report</p>
              <p className="text-sm text-foreground-secondary mt-1">Run the scan again, or see the list above for why the checks did not run.</p>
            </div>
          ) : (
            <div className="rounded-2xl border border-emerald-400/40 bg-emerald-500/10 p-6 text-center">
              <p className="text-emerald-100 font-semibold">No issues in the modules we ran</p>
              <p className="text-sm text-emerald-100/90 mt-1">
                Consider running a deeper suite to check more dimensions.
              </p>
            </div>
          )}

          {/* One question, once per scan — the answer is what reaches us
              before a review site does. */}
          <ScanFeedback surface={suite} scanId={result.scanId} tier={feedbackTier} contextKey={result.targetUrl} />

          {cardPlan.paywall === "offer" && result.paywall && (
            <PaywallCard paywall={result.paywall} targetUrl={result.targetUrl} />
          )}
          {cardPlan.paywall === "closed" && result.paywall && (
            // The server said paused (or sent no checkout URL): the paused line, never a buy link.
            <FreePreviewEnds remaining={result.paywall.remainingCount} targetUrl={result.targetUrl}>
              <p role="status">{SALES_PAUSED_LINE}</p>
            </FreePreviewEnds>
          )}

          <div className="text-center pt-4">
            <p className="text-xs text-muted">
              Powered by the{" "}
              <Link href="/" className="text-accent hover:underline font-medium">
                GateTest
              </Link>{" "}
              engine — {suite === "web" ? siteStats.suites.web : siteStats.suites.wp}-module live-site suite; the real-browser pass is reported separately and says so when it did not run.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
