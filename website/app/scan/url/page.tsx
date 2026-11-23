"use client";

import { Suspense, useState, useRef, useEffect, useCallback } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import PageHero from "../../components/site/PageHero";
import Section from "../../components/site/Section";
import type { WebFinding, WebScanResult } from "../../lib/website-scanner";
import { HOSTED_FULL_SCAN_MODULES, TOTAL_MODULES } from "@/app/lib/module-count";
import { tierPrice } from "@/app/lib/format-price";
import { SalesGate } from "@/app/components/SalesGate";
import NewScanLink from "@/app/components/NewScanLink";
import { customerApiError } from "@/app/lib/api-error";
import { requestErrorMessage, timeoutSignal, TIMEOUT_MS } from "../status/fetch-timeout";

const SEVERITY_CONFIG = {
  critical: {
    label: "Critical",
    dot: "bg-red-500",
    bg: "bg-red-500/5",
    border: "border-red-500/20",
    text: "text-foreground",
    badge: "bg-red-500/10 text-foreground",
  },
  warning: {
    label: "Warning",
    dot: "bg-amber-500",
    bg: "bg-amber-500/5",
    border: "border-amber-500/20",
    text: "text-foreground",
    badge: "bg-amber-500/10 text-foreground",
  },
  info: {
    label: "Info",
    dot: "bg-sky-500",
    bg: "bg-sky-500/5",
    border: "border-sky-500/20",
    text: "text-foreground",
    badge: "bg-sky-500/10 text-foreground",
  },
  pass: {
    label: "Pass",
    dot: "bg-emerald-500",
    bg: "bg-emerald-500/5",
    border: "border-emerald-500/20",
    text: "text-foreground",
    badge: "bg-emerald-500/10 text-foreground",
  },
};

const SECTION_H2 = "text-sm font-semibold text-muted uppercase tracking-widest mb-3";

function ScoreRing({ score }: { score: number }) {
  const color =
    score >= 80 ? "var(--success)" : score >= 50 ? "var(--warning)" : "var(--danger)";
  const r = 40;
  const circ = 2 * Math.PI * r;
  const offset = circ - (score / 100) * circ;

  return (
    <div className="relative w-28 h-28 flex items-center justify-center shrink-0">
      <svg className="absolute inset-0 -rotate-90" width="112" height="112">
        <circle cx="56" cy="56" r={r} fill="none" stroke="var(--border)" strokeWidth="10" />
        <circle
          cx="56"
          cy="56"
          r={r}
          fill="none"
          stroke={color}
          strokeWidth="10"
          strokeLinecap="round"
          strokeDasharray={circ}
          strokeDashoffset={offset}
          style={{ transition: "stroke-dashoffset 1s ease" }}
        />
      </svg>
      <div className="text-center">
        <div className="font-display text-3xl font-bold text-foreground">{score}</div>
        <div className="text-2xs text-muted">/ 100</div>
      </div>
    </div>
  );
}

function FindingCard({ finding }: { finding: WebFinding }) {
  const [expanded, setExpanded] = useState(finding.severity === "critical");
  const cfg = SEVERITY_CONFIG[finding.severity];

  return (
    <div className={`rounded-xl border ${cfg.border} ${cfg.bg} overflow-hidden`}>
      <button
        className="w-full text-left px-4 py-3 flex items-start gap-3"
        onClick={() => setExpanded((e) => !e)}
        aria-expanded={expanded}
      >
        <span className="mt-1.5 shrink-0 inline-flex items-center">
          <span className={`inline-block h-2.5 w-2.5 rounded-full ${cfg.dot}`} aria-hidden />
          <span className="sr-only">{cfg.label}</span>
        </span>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`text-sm font-semibold ${cfg.text}`}>
              {finding.title}
            </span>
            <span className={`text-2xs px-2 py-0.5 rounded-full font-medium ${cfg.badge}`}>
              {finding.category}
            </span>
          </div>
        </div>
        <span className="text-muted text-xs mt-0.5 shrink-0">{expanded ? "▲" : "▼"}</span>
      </button>

      {expanded && (
        <div className="px-4 pb-4 space-y-2">
          <p className="text-sm text-foreground-secondary leading-relaxed">{finding.detail}</p>
          {finding.fix && (
            <div className="mt-2 rounded-lg bg-[var(--surface-solid)] border border-border px-3 py-2">
              <p className="text-2xs text-muted font-semibold uppercase tracking-wider mb-1">How to fix</p>
              <p className="text-sm text-foreground leading-relaxed">{finding.fix}</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Inline validation for the URL field: a message, or null when it is scannable. */
function urlProblem(value: string): string | null {
  if (!value) return "Enter a website address to scan, for example https://mywebsite.com.";
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname.includes(".")) throw new Error("bad");
    return null;
  } catch {
    return "That does not look like a website address. Try something like https://mywebsite.com.";
  }
}

/** A response time in milliseconds a person can read ("850ms", "1.2s"). */
function formatMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function UrlScanInner() {
  const searchParams = useSearchParams();
  const [url, setUrl] = useState(() => searchParams.get("q") || "");
  const [scanning, setScanning] = useState(false);
  const [result, setResult] = useState<WebScanResult | null>(null);
  const [apiError, setApiError] = useState<string | null>(null);
  const [lastTarget, setLastTarget] = useState("");
  const [urlError, setUrlError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const didAutoScan = useRef(false);

  const runScan = useCallback(async (targetUrl: string) => {
    setScanning(true);
    setResult(null);
    setApiError(null);
    setLastTarget(targetUrl);
    try {
      const res = await fetch("/api/scan/url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: targetUrl }),
        signal: timeoutSignal(TIMEOUT_MS.urlScan),
      });
      const data = (await res.json().catch(() => null)) as (WebScanResult & { error?: string }) | null;
      if (!data) {
        setApiError(`The scan service answered HTTP ${res.status} with a reply this page could not read. Try again.`);
      } else if (!res.ok || data.error) {
        setApiError(customerApiError(data, "Scan failed. Please try again."));
      } else {
        setResult(data);
      }
    } catch (err) {
      setApiError(requestErrorMessage(err, "The scan"));
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    const q = searchParams.get("q");
    if (q && !didAutoScan.current) {
      didAutoScan.current = true;
      runScan(q);
    } else {
      inputRef.current?.focus();
    }
  }, [searchParams, runScan]);

  function handleScan(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = url.trim();
    const problem = urlProblem(trimmed);
    setUrlError(problem);
    if (problem) {
      inputRef.current?.focus();
      return;
    }
    runScan(trimmed);
  }

  const criticals = result?.findings.filter((f) => f.severity === "critical") ?? [];
  const warnings = result?.findings.filter((f) => f.severity === "warning") ?? [];
  const infos = result?.findings.filter((f) => f.severity === "info") ?? [];
  const passes = result?.findings.filter((f) => f.severity === "pass") ?? [];

  return (
    <main>
      <PageHero
        align="center"
        eyebrow="Free website health check"
        title={<>Is your website <span className="text-accent">healthy?</span></>}
        lede="Paste any website URL. We check security, speed, SEO, mobile-friendliness, and accessibility — and explain every issue in plain English."
        actions={
          <form onSubmit={handleScan} className="w-full max-w-2xl mx-auto">
            <div className="flex gap-2">
              <input
                ref={inputRef}
                type="text"
                value={url}
                onChange={(e) => { setUrl(e.target.value); if (urlError) setUrlError(null); }}
                aria-invalid={urlError ? true : undefined}
                aria-describedby={urlError ? "scan-url-error" : undefined}
                placeholder="https://mywebsite.com"
                aria-label="Website URL to scan"
                className="flex-1 min-w-0 bg-[var(--surface-solid)] border border-border rounded-xl px-4 py-3.5 text-foreground placeholder:text-muted text-sm focus:outline-none focus:border-accent/50 focus:ring-1 focus:ring-accent/30 transition-all"
                disabled={scanning}
              />
              <button
                type="submit"
                disabled={scanning}
                className="btn-cta px-6 py-3.5 text-sm font-semibold rounded-xl disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
              >
                {scanning ? "Scanning…" : "Scan Now"}
              </button>
            </div>
            {(urlError || apiError) && (
              <p
                id={urlError ? "scan-url-error" : undefined}
                role={urlError ? "alert" : undefined}
                className="mt-3 text-sm text-danger text-center"
              >
                {urlError ?? apiError}
                {apiError && !urlError && lastTarget && (
                  <>
                    {" "}
                    <button type="button" onClick={() => runScan(lastTarget)} className="underline">Try again</button>
                  </>
                )}
              </p>
            )}
          </form>
        }
      />

      <Section narrow>
        {/* Scanning indicator */}
        {scanning && (
          <div className="text-center py-16 space-y-4">
            <div className="inline-flex items-center gap-3 text-muted">
              <svg className="animate-spin w-5 h-5 text-accent" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
              <span className="text-sm">Fetching your site and running checks…</span>
            </div>
            <p className="text-xs text-muted">This check stops waiting after {TIMEOUT_MS.urlScan / 1000} seconds and says so.</p>
          </div>
        )}

        {/* Results */}
        {result && !scanning && (
          <div className="space-y-6 animate-fade-in">
            {/* Score header */}
            <div className="card p-6 flex flex-col sm:flex-row items-center gap-6">
              <ScoreRing score={result.summary.score} />
              <div className="flex-1 min-w-0 w-full text-center sm:text-left">
                <div className="text-foreground font-semibold text-lg mb-1 truncate" title={result.finalUrl}>
                  {result.finalUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")}
                </div>
                <div className="flex flex-wrap justify-center sm:justify-start gap-3 text-sm">
                  {result.summary.critical > 0 && (
                    <span className="text-foreground font-medium inline-flex items-center gap-1.5">
                      <span className="inline-block h-2.5 w-2.5 rounded-full bg-red-500" aria-hidden />
                      {result.summary.critical} critical
                    </span>
                  )}
                  {result.summary.warnings > 0 && (
                    <span className="text-foreground font-medium inline-flex items-center gap-1.5">
                      <span className="inline-block h-2.5 w-2.5 rounded-full bg-amber-500" aria-hidden />
                      {result.summary.warnings} warnings
                    </span>
                  )}
                  {result.summary.passed > 0 && (
                    <span className="text-foreground font-medium inline-flex items-center gap-1.5">
                      <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-500" aria-hidden />
                      {result.summary.passed} passed
                    </span>
                  )}
                </div>
                <div className="mt-2 text-xs text-muted flex flex-wrap justify-center sm:justify-start items-center gap-3">
                  <span>{formatMs(result.responseMs)} response · HTTP {result.statusCode}{result.finalUrl !== result.url ? " · followed redirect" : ""}</span>
                  {result.platform && (
                    <span className="px-2 py-0.5 rounded-full section-alt border border-border text-muted text-2xs font-medium">
                      {result.platform.name}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Issue #643 / Voice rule 6 — state the limit in the same
                breath as the claim: this is a shallow header/HTML probe,
                not the 125-module engine, and the hosted scan is right
                there for anyone who wants the real thing. */}
            <p className="text-xs text-muted text-center sm:text-left">
              Quick checks on the fetched page, not the full engine.{" "}
              <Link href="/web" className="underline hover:no-underline">
                Run the hosted web scan
              </Link>{" "}
              for the full engine.
            </p>

            {/* Score legend */}
            {result.summary.critical > 0 && (
              <div className="rounded-xl border border-red-500/20 bg-red-500/5 px-4 py-3 text-sm text-foreground leading-relaxed">
                <strong>Your site has critical issues</strong> that could expose visitors to risk or
                harm your search ranking. Fix the red items first.
              </div>
            )}
            {result.summary.critical === 0 && result.summary.warnings > 0 && (
              <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 px-4 py-3 text-sm text-foreground leading-relaxed">
                <strong>Looking mostly good!</strong> There are a few things worth improving
                to protect your visitors and improve your Google ranking.
              </div>
            )}
            {result.summary.critical === 0 && result.summary.warnings === 0 && (
              <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-4 py-3 text-sm text-foreground leading-relaxed">
                <strong>No critical or warning-level issues</strong> in these quick checks of the fetched
                page. That is not a full audit: it does not cover pages we did not fetch or anything behind a login.
              </div>
            )}

            {/* Critical findings */}
            {criticals.length > 0 && (
              <section>
                <h2 className={SECTION_H2}>
                  Critical — fix these first
                </h2>
                <div className="space-y-2">
                  {criticals.map((f, i) => <FindingCard key={i} finding={f} />)}
                </div>
              </section>
            )}

            {/* Warnings */}
            {warnings.length > 0 && (
              <section>
                <h2 className={SECTION_H2}>
                  Warnings — worth fixing
                </h2>
                <div className="space-y-2">
                  {warnings.map((f, i) => <FindingCard key={i} finding={f} />)}
                </div>
              </section>
            )}

            {/* Info */}
            {infos.length > 0 && (
              <section>
                <h2 className={SECTION_H2}>
                  Notices
                </h2>
                <div className="space-y-2">
                  {infos.map((f, i) => <FindingCard key={i} finding={f} />)}
                </div>
              </section>
            )}

            {/* Passes (collapsed by default) */}
            {passes.length > 0 && (
              <details className="group">
                <summary className="cursor-pointer text-sm font-semibold text-muted uppercase tracking-widest mb-3 list-none flex items-center gap-2 select-none">
                  <span className="inline-block transition-transform group-open:rotate-90" aria-hidden="true">▶</span>
                  {passes.length} checks passing
                </summary>
                <div className="mt-3 space-y-2">
                  {passes.map((f, i) => <FindingCard key={i} finding={f} />)}
                </div>
              </details>
            )}

            {/* Platform fix files — downloadable configs */}
            {result.platform?.canAutoFix && result.platform.fixFiles && result.platform.fixFiles.length > 0 && (
              <div className="rounded-2xl border border-emerald-500/25 bg-emerald-500/5 p-5">
                <div className="flex items-center gap-2 mb-3">
                  <h2 className="text-foreground font-semibold text-sm">
                    We generated a fix file for your {result.platform.name} site
                  </h2>
                </div>
                {result.platform.fixFiles.map((f, i) => (
                  <div key={i} className="mb-4">
                    <div className="flex items-center justify-between mb-2">
                      <code className="text-xs text-foreground font-mono">{f.filename}</code>
                      <button
                        onClick={() => {
                          const blob = new Blob([f.content], { type: "text/plain" });
                          const a = document.createElement("a");
                          a.href = URL.createObjectURL(blob);
                          a.download = f.filename.split(" ")[0];
                          a.click();
                          URL.revokeObjectURL(a.href);
                        }}
                        className="text-xs px-3 py-1 rounded-lg bg-emerald-500/10 border border-emerald-500/25 text-foreground hover:bg-emerald-500/20 transition-colors font-medium"
                      >
                        ↓ Download
                      </button>
                    </div>
                    {/* The generated file is what the customer pastes into their server — a dark panel */}
                    <pre className="text-2xs text-panel-foreground bg-panel rounded-lg p-3 overflow-x-auto leading-relaxed border border-panel-border">
                      {f.content}
                    </pre>
                    <p className="mt-2 text-xs text-muted leading-relaxed">{f.instructions}</p>
                  </div>
                ))}
              </div>
            )}

            {/* Manual steps for platforms where file injection isn't possible */}
            {result.platform?.manualSteps && result.platform.manualSteps.length > 0 && !result.platform.canAutoFix && (
              <div className="rounded-2xl border border-sky-500/20 bg-sky-500/5 p-5">
                <div className="flex items-center gap-2 mb-3">
                  <h2 className="text-foreground font-semibold text-sm">
                    How to fix these issues on {result.platform.name}
                  </h2>
                </div>
                <ol className="space-y-2">
                  {result.platform.manualSteps.map((step, i) => (
                    <li key={i} className="flex gap-3 text-sm text-foreground-secondary leading-relaxed">
                      <span className="shrink-0 w-5 h-5 rounded-full bg-sky-500/10 text-foreground text-2xs font-bold flex items-center justify-center mt-0.5">{i + 1}</span>
                      <span>{step}</span>
                    </li>
                  ))}
                </ol>
              </div>
            )}

            {/* CTA — scan a repo for deeper analysis */}
            <div className="card-highlight p-6 text-center">
              <p className="text-foreground font-semibold mb-1">
                This was a surface-level website check.
              </p>
              <p className="text-muted text-sm mb-4">
                If you have a git repository, GateTest&apos;s engine ({TOTAL_MODULES} modules) checks security
                vulnerabilities, supply-chain risks, dependency issues, and more. The free preview runs on any public GitHub repo.
                <SalesGate closed={null}>
                  {" "}The paid Full Scan runs the {HOSTED_FULL_SCAN_MODULES}-module repository suite; on Scan + Fix ({tierPrice("scan_fix")}) and
                  Forensic Scan ({tierPrice("nuclear")}) we also open a fix PR for the findings it can fix.
                </SalesGate>
              </p>
              <div className="flex flex-col sm:flex-row gap-3 justify-center">
                <NewScanLink className="btn-cta px-6 py-2.5 text-sm font-semibold rounded-xl text-center">
                  Scan My GitHub Repo →
                </NewScanLink>
                <button
                  onClick={() => { setResult(null); setUrl(""); setTimeout(() => inputRef.current?.focus(), 50); }}
                  className="btn-secondary px-6 py-2.5 text-sm font-semibold rounded-xl"
                >
                  Scan Another URL
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Empty state: what the check covers, as plain text (nothing here is clickable) */}
        {!scanning && !result && (
          <p className="text-center text-xs text-muted">
            Checks: security headers, page speed, mobile-friendliness, SEO essentials.
          </p>
        )}
      </Section>
    </main>
  );
}

export default function UrlScanPage() {
  return (
    <Suspense fallback={
      <main className="flex items-center justify-center py-24">
        <p className="text-muted text-sm">Loading…</p>
      </main>
    }>
      <UrlScanInner />
    </Suspense>
  );
}
