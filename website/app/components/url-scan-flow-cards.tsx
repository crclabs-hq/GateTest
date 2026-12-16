"use client";

import { PLATE } from "./scan-report-header";
import { useEffect, useState } from "react";
import Link from "next/link";
import {
  type Finding,
  type HealthScore,
  type ModuleCheckSummary,
  type Recommendation,
  type ScanResult,
  gradeBandClasses,
  SEVERITY_STYLES,
} from "./url-scan-flow-types";
import { completenessForCard, partialPhrase } from "../lib/health-score";
import { moduleLabel } from "../lib/module-label";
import { customerReason, customerSummary, summarizeNotChecked } from "../lib/not-checked-copy";
import { FindingWrong } from "./FindingWrong";
import { SalesClosedNote, SalesGate } from "./SalesGate";

function IconMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
      <circle cx="12" cy="12" r="8" />
    </svg>
  );
}

interface HealthScoreCardProps extends HealthScore {
  /** Issue #643 — modules that reported themselves not-checked on this
   *  scan (a URL-only scan has no source files for the six file-scanning
   *  modules to read). Optional so an older cached/shared result still
   *  renders without this line. */
  notCheckedModules?: string[];
  /** Issue #658 item 1 — per-module not-checked reason, same text the live
   *  stream showed. Optional so an older cached/shared result (pre-fix)
   *  still renders, falling back to the bare names in `notCheckedModules`. */
  notCheckedReasons?: Array<{ module: string; reason: string }>;
  totalModules?: number;
  /** Issue #658 item 2 — why the score moved since the last scan of THIS
   *  URL from this browser (persisted client-side; there's no server-side
   *  scan history for /web to read instead). `null`/absent when there's
   *  nothing to explain (no prior scan, or coverage unchanged). */
  scoreChangeNote?: string | null;
}

/**
 * The one place the page says what did not run: the count, then one customer sentence per class
 * (never the raw reason; that stays in the signed JSON and the server log).
 */
export function NotCheckedLines({ notCheckedModules, notCheckedReasons, totalModules }: {
  notCheckedModules?: string[];
  notCheckedReasons?: Array<{ module: string; reason: string }>;
  totalModules?: number;
}) {
  const names = notCheckedModules ?? [];
  if (names.length === 0) return null;
  const reasons = notCheckedReasons && notCheckedReasons.length > 0 ? notCheckedReasons : names.map((module) => ({ module, reason: "" }));
  const lines = summarizeNotChecked(reasons);
  return (
    <div className="text-sm text-foreground-secondary mt-4 pt-4 border-t border-border">
      <p className="font-medium text-foreground">{names.length} of {Math.max(totalModules ?? 0, names.length)} checks did not run on this scan</p>
      <ul className="list-disc pl-5 mt-2 space-y-1.5 leading-relaxed">
        {lines.map((l) => <li key={l.key}>{l.text}</li>)}
      </ul>
    </div>
  );
}

export function HealthScoreCard({ score, grade, summary, completeness: serverCompleteness, notCheckedModules, notCheckedReasons, totalModules, scoreChangeNote }: HealthScoreCardProps) {
  // One definition of "did every check run" (lib/health-score.js): never
  // green when partial, no grade when nothing ran.
  const completeness = completenessForCard({ completeness: serverCompleteness, notCheckedModules, totalModules });
  const noGrade = completeness.state === "none" || grade === null || score === null;
  const partial = !noGrade && completeness.state === "partial";
  const colors = gradeBandClasses(grade, completeness.state);
  const [displayScore, setDisplayScore] = useState(0);

  useEffect(() => {
    let current = 0;
    const target = score ?? 0;
    const stepMs = 18;
    const steps = 40;
    const inc = target / steps;
    const id = setInterval(() => {
      current += inc;
      if (current >= target) {
        current = target;
        clearInterval(id);
      }
      setDisplayScore(Math.round(current));
    }, stepMs);
    return () => clearInterval(id);
  }, [score]);

  return (
    <div className={`rounded-3xl border border-border ${colors.bg} p-8 sm:p-10 ring-1 ${colors.ring}`}>
      <div className="flex flex-col sm:flex-row items-start sm:items-center gap-8">
        <div className="flex flex-col items-center sm:items-start shrink-0">
          <p className="text-sm font-medium uppercase tracking-wider text-muted mb-1">Health Score</p>
          <div className="flex items-baseline gap-2">
            <span className={`text-7xl sm:text-8xl font-bold tabular-nums tracking-tight ${noGrade ? "text-muted" : "text-foreground"}`}>
              {noGrade ? "—" : displayScore}
            </span>
            {!noGrade && <span className="text-2xl font-semibold text-muted">/ 100</span>}
          </div>
        </div>

        <div className="flex-1 w-full">
          <div className="flex items-center gap-3 mb-3">
            <span
              className={`inline-flex items-center justify-center w-12 h-12 rounded-full text-2xl font-bold ${colors.bar} text-white shadow-md`}
              aria-label={noGrade ? "No grade — not checked" : `Grade ${grade}`}
            >
              {noGrade ? "—" : grade}
            </span>
            <div>
              <p className="text-lg font-semibold text-foreground">
                {noGrade ? (completeness.checkedCount > 0 ? "No grade" : "Not checked") : `Grade ${grade}`}
                {partial && <span className={`ml-2 text-sm font-medium ${colors.text}`}>· {completeness.label}</span>}
              </p>
              <p className="text-sm text-muted">
                {noGrade && (completeness.checkedCount > 0 ? "The page could not be read, so there is no grade" : "No check produced a result, so there is no grade")}
                {partial && `${partialPhrase(grade, completeness.notCheckedCount)} — the grade covers only the checks that ran`}
                {!noGrade && !partial && grade === "A" && "Excellent — your site is well-hardened"}
                {!noGrade && !partial && grade === "B" && "Good — a few hardening opportunities"}
                {!noGrade && !partial && grade === "C" && "Fair — meaningful issues need attention"}
                {!noGrade && !partial && grade === "D" && "Poor — significant security & quality gaps"}
                {!noGrade && !partial && grade === "F" && "Critical — multiple urgent issues found"}
              </p>
            </div>
          </div>

          <div className="w-full h-3 rounded-full bg-white/10 overflow-hidden shadow-inner">
            <div
              className={`h-full ${colors.bar} transition-all duration-1000 ease-out`}
              style={{ width: `${noGrade ? 0 : score}%` }}
              aria-hidden
            />
          </div>

          <p className="text-sm text-muted mt-3">{customerSummary(summary, notCheckedModules?.length ?? 0, totalModules ?? 0)}</p>
          <NotCheckedLines
            notCheckedModules={notCheckedModules}
            notCheckedReasons={notCheckedReasons}
            totalModules={totalModules}
          />
          {scoreChangeNote && (
            <p className="text-xs text-amber-100 bg-amber-500/10 ring-1 ring-inset ring-amber-400/40 rounded-lg px-3 py-2 mt-3">
              {scoreChangeNote}
            </p>
          )}
          {/* Issue #658 item 2 (Tallrig correction 2026-09-22): a hosted
              scan's page budget and browser engine set are NOT the same
              as a desktop CLI crawl's — a customer comparing the two
              numbers needs to know they are different measurements, not
              a regression. */}
          <p className="text-xs text-muted/80 mt-2">
            This is a hosted scan — it uses this engine&apos;s own page budget and browser engine set.
            A desktop CLI crawl of the same site may use a different page budget or browser engines,
            so the two scores are not directly comparable.
          </p>
        </div>
      </div>
    </div>
  );
}

export function StatCard({ label, value, accent, hint }: { label: string; value: number | string; accent: "rose" | "amber" | "slate" | "teal" | "muted"; hint?: string }) {
  const accentMap = {
    rose: "text-rose-400",
    amber: "text-amber-400",
    slate: "text-slate-300",
    teal: "text-sky-300",
    muted: "text-muted",
  };
  return (
    <div className="rounded-2xl border border-border bg-[var(--surface-solid)] p-5">
      <p className="text-xs font-medium uppercase tracking-wider text-muted">{label}</p>
      <p className={`text-3xl font-bold tabular-nums mt-1 ${accentMap[accent]}`}>{value}</p>
      {hint && <p className="text-xs text-muted mt-1 leading-snug">{hint}</p>}
    </div>
  );
}

export function FindingRow({ finding, index, scanId, tier }: { finding: Finding; index: number; scanId?: string | null; tier?: string | null }) {
  const sev = SEVERITY_STYLES[finding.severity];
  const showCount = finding.instanceCount && finding.instanceCount > 1;
  // The .gatetestignore identity of the cluster — module:rule, never content.
  const ruleId = finding.ruleKey.includes(":") ? finding.ruleKey : `${finding.module}:${finding.ruleKey}`;
  return (
    <details
      className="group rounded-2xl border border-border bg-[var(--surface-solid)] overflow-hidden transition-shadow hover:shadow-sm"
      style={{ animationDelay: `${index * 60}ms` }}
    >
      <summary className="list-none cursor-pointer p-5 flex items-start gap-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
        <span className={`shrink-0 mt-1 w-2.5 h-2.5 rounded-full ${sev.dot}`} aria-hidden />
        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2 mb-1.5">
            <span className={`text-xs font-semibold uppercase tracking-wider px-2 py-0.5 rounded-md ${sev.badge}`}>
              {sev.label}
            </span>
            {finding.highSignal && (
              <span className="text-xs font-semibold px-2 py-0.5 rounded-md bg-orange-500/15 text-orange-200 ring-1 ring-inset ring-orange-400/40">
                High signal
              </span>
            )}
            {showCount && (
              <span className="text-xs font-medium text-muted">
                {finding.instanceCount} occurrence{finding.instanceCount! > 1 ? "s" : ""}
              </span>
            )}
            {(finding.verdictSource === "model" || finding.verdictSource === "mixed") && (
              <span
                className="text-xs font-medium px-2 py-0.5 rounded-md bg-slate-500/15 text-slate-200 ring-1 ring-inset ring-slate-400/40"
                title="This finding's verdict came from a model reviewing the code, not a deterministic rule."
              >
                Model-judged
              </span>
            )}
            <span className="text-xs text-muted truncate">{moduleLabel(finding.module)}</span>
          </div>
          <h3 className="font-semibold text-foreground leading-snug">{finding.title}</h3>
        </div>
        <svg
          className="shrink-0 w-5 h-5 text-muted transition-transform group-open:rotate-180 mt-1"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          aria-hidden
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </summary>
      <div className="px-5 pb-5 -mt-2">
        <div className="border-t border-border pt-4 text-sm text-muted whitespace-pre-line leading-relaxed">
          {finding.body || "No additional detail."}
        </div>
        <p className="mt-3 text-xs font-mono text-muted flex flex-wrap items-center gap-3">
          <span>Rule: <span className="text-foreground">{finding.ruleKey}</span></span>
          <FindingWrong rule={ruleId} scanId={scanId} tier={tier} className="font-sans" />
        </p>
      </div>
    </details>
  );
}

export function RecommendationCard({ rec }: { rec: Recommendation }) {
  const detected = rec.detected || {};
  const detectedBits: string[] = [];
  if (detected.cms) detectedBits.push(detected.cms);
  if (detected.framework) detectedBits.push(detected.framework);
  if (detected.cdn && detected.cdn !== detected.server) detectedBits.push(detected.cdn);
  if (detected.server) detectedBits.push(detected.server);
  if (detected.language) detectedBits.push(detected.language);
  return (
    <div className="mt-6 max-w-2xl mx-auto rounded-2xl border border-accent/20 bg-accent/5 p-5">
      <div className="flex items-start gap-3">
        <span className="shrink-0 inline-flex items-center justify-center w-8 h-8 rounded-full bg-accent/15 text-accent">
          <IconMark />
        </span>
        <div className="flex-1">
          <div className="flex flex-wrap items-baseline gap-2 mb-2">
            <p className="font-semibold text-foreground">Detected</p>
            {detectedBits.length > 0 ? (
              <p className="text-sm text-muted">
                {detectedBits.map((d, i) => (
                  <span key={d}>
                    {i > 0 && <span className="mx-1.5 text-muted/60">·</span>}
                    <span className="text-foreground font-medium">{d}</span>
                  </span>
                ))}
              </p>
            ) : (
              <p className="text-sm text-muted">No specific framework — generic web site</p>
            )}
          </div>
          <p className="text-sm text-foreground/90 leading-relaxed">
            <span className="font-semibold">Recommended:</span>{" "}
            {rec.recommendation.suiteDescription.toLowerCase()}
            {/* The tier and its price are a paid prompt: only while sales are open. */}
            <SalesGate closed={null}>
              {" "}at{" "}
              <span className="font-semibold capitalize">{rec.recommendation.tier.replace("_", " + ")}</span> tier
              {rec.recommendation.tier !== "quick" && (
                <span className="text-muted"> (${rec.recommendation.priceUsd})</span>
              )}
            </SalesGate>
            .
          </p>
          {rec.recommendation.reasoning[0] && (
            <p className="text-sm text-muted leading-relaxed mt-1">
              {rec.recommendation.reasoning[0]}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Free "what we checked" view for the four live-URL modules (issue #648
 * item 4). Check NAMES and pass/fail state render for every viewer,
 * free or paid — this component never reads `Finding.body` (the fix
 * guidance), which stays behind the paywall on the findings list below it.
 * Renders nothing when the scan carries no module breakdown (an older
 * cached/shared result, or a scan with zero live modules run).
 */
/**
 * The human sentence for a check: the title of the finding it raised when there is one, else its id's last
 * segment as words. The rule id stays beside it, labelled, because customers use it in .gatetestignore.
 */
function checkTitle(name: string, titles?: Record<string, string>): string {
  if (titles && titles[name]) return titles[name];
  // A per-page check id ends in the page it ran on (seo:og:title:https://site/): the words are what sits before it.
  const tail = name.replace(/:https?:\/\/.*$/, "").split(":").slice(1).join(" ") || name;
  const words = tail.replace(/[-_]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Check";
}

export function ModuleChecksCard({ moduleChecks, titles }: { moduleChecks?: ModuleCheckSummary[]; titles?: Record<string, string> }) {
  if (!moduleChecks || moduleChecks.length === 0) return null;
  return (
    <details className="rounded-2xl border border-white/15 bg-white/[0.04] px-6 py-4">
      <summary className="cursor-pointer text-sm font-semibold text-foreground">
        What we checked <span className="font-normal text-muted">{moduleChecks.reduce((n, m) => n + m.checks.length, 0)} checks, {moduleChecks.reduce((n, m) => n + m.checks.filter((c) => !c.passed).length, 0)} failed</span>
      </summary>
      <p className="text-xs text-muted mt-3 mb-4">
        Check names and pass/fail status are always free. Fix guidance for each finding is below, in the findings list.
      </p>
      <div className="space-y-4">
        {moduleChecks.map((m) => (
          <div key={m.module}>
            <div className="flex items-center gap-2">
              <p className="text-sm font-semibold text-foreground">{moduleLabel(m.module)}</p>
              {typeof m.duration === "number" && (
                <span className="text-xs font-mono text-muted">{m.duration}ms</span>
              )}
            </div>
            {m.status === "not-checked" ? (
              <p className="text-xs text-muted italic mt-1">not checked — {customerReason(m.reason, m.module)}</p>
            ) : m.checks.length === 0 ? (
              <p className="text-xs text-muted italic mt-1">no applicable checks on this page</p>
            ) : (
              <ul className="mt-1.5 space-y-1.5">
                {m.checks.map((c) => (
                  <li key={c.name} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
                    <span className={c.passed ? "text-emerald-300" : "text-rose-300"} aria-label={c.passed ? "passed" : "failed"}>{c.passed ? "✓" : "✗"}</span>
                    <span className="text-foreground">{checkTitle(c.name, titles)}</span>
                    <span className="text-xs text-muted">Rule <code className="font-mono">{c.name}</code></span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>
    </details>
  );
}

/**
 * The end of the free preview. While sales are open it offers the full
 * report at its price; while paused (or when the status cannot be read) it
 * still says how many issues the preview left out — that count is a fact
 * about the scan — but offers nothing to buy.
 */
export function PaywallCard({ paywall, targetUrl }: { paywall: NonNullable<ScanResult["paywall"]>; targetUrl: string }) {
  const hidden = `${paywall.remainingCount} more issue${paywall.remainingCount === 1 ? "" : "s"} not shown in the free preview`;
  return (
    <SalesGate
      closed={
        <section aria-label="Free preview ends here" className="rounded-2xl border border-border bg-[var(--surface-solid)] p-6 sm:p-8">
          <h3 className="text-xl font-semibold text-foreground mb-3">{hidden}</h3>
          <SalesClosedNote />
        </section>
      }
    >
      <PaywallOffer paywall={paywall} targetUrl={targetUrl} />
    </SalesGate>
  );
}

function PaywallOffer({ paywall, targetUrl }: { paywall: NonNullable<ScanResult["paywall"]>; targetUrl: string }) {
  return (
    <div className={`${PLATE} p-8 sm:p-10`}>
      <div className="flex flex-col sm:flex-row items-start sm:items-center gap-6">
        <div className="flex-1">
          <p className="font-mono text-xs uppercase tracking-[0.16em] text-[var(--sky)] mb-3">Free preview ends here</p>
          <h3 className="text-2xl sm:text-4xl font-semibold tracking-tight leading-tight text-foreground mb-3">
            {paywall.remainingCount} more issue{paywall.remainingCount === 1 ? "" : "s"} in the full report
          </h3>
          <p className="text-[var(--ink-2)] leading-relaxed max-w-xl">
            See every finding, plain-English fix instructions, and the full health-score breakdown.
            One-shot purchase, no subscription, no signup. Pay only if you want the details.
          </p>
        </div>
        <Link
          href={`${paywall.ctaUrl}&url=${encodeURIComponent(targetUrl)}`}
          className="v2-btn v2-btn-primary shrink-0 inline-flex items-center justify-center gap-2 min-h-14 px-8 text-lg"
        >
          Unlock for ${paywall.fullReportPriceUsd}
          <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" />
          </svg>
        </Link>
      </div>
    </div>
  );
}
