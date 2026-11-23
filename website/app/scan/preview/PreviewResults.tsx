"use client";

import { useState } from "react";
import { CLI_QUICK_COMMAND, INSTALL_SCRIPT_CMD, distribution } from "@/app/lib/distribution";
import Link from "next/link";
<<<<<<< Updated upstream
import { siteUrl, badgeUrl as badgeUrlFor } from "@/app/lib/site-url";
import { withRef } from "@/app/lib/attribution";
import { TOTAL_MODULES, HOSTED_FULL_SCAN_MODULES } from "@/app/lib/module-count";
=======
import { badgeImageUrl, badgeMarkdown as badgeEmbedMarkdown } from "@/app/lib/badge-embed";
import { TOTAL_MODULES, FULL_SCAN_MODULES } from "@/app/lib/module-count";
>>>>>>> Stashed changes
import { ScanFeedback } from "@/app/components/ScanFeedback";
import { FindingWrong } from "@/app/components/FindingWrong";
import { SalesClosedNote, SalesGate } from "@/app/components/SalesGate";
import { StateGlyph, type GlyphState } from "@/app/components/StateGlyph";
import { moduleLabel } from "@/app/lib/module-label";

// The severity map (src/core/severity-map.js): the band, its shape and its
// word come from the engine's one definition — the same answer /playground,
// the CLI's JSON and the PR comment give for a finding (onboarding PR 12).
type Band = "blocking" | "held" | "warning" | "info";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const severityMap = require("@/app/lib/severity-map") as {
  BAND_ORDER: readonly Band[];
  bandInfo: (band: string) => { band: Band; glyphState: GlyphState; word: string };
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { FREE_SUITE_LABEL } = require("@/app/lib/free-suite") as { FREE_SUITE_LABEL: string };

interface ModuleSummary {
  module: string;
  status: string;
  issues: number;
}

interface PreviewFinding {
  module: string;
  /** The severity map's band; older API answers carry only `severity`. */
  band?: Band;
  severity: "error" | "warning" | "info";
  file: string | null;
  line: number | null;
  message: string;
}

interface PreviewResult {
  ok: boolean;
  repo?: string;
  durationMs?: number;
  moduleSummary?: ModuleSummary[];
  /** The modules that ran, from the engine (never a typed count). */
  modulesRun?: string[];
  findings?: PreviewFinding[];
  total?: number;
  truncated?: boolean;
  nextStep?: { message: string; command?: string; url?: string };
  /** The time-budget cut (gate-verdict.js partialSummaryOf): null on a full run. A cut preview is never a pass. */
  partial?: { status: "PARTIAL" | "NOT_CHECKED"; sentence?: string } | null;
  checked?: "full" | "partial" | "not_checked";
  error?: string;
  hint?: string;
}

/** The finding's band: from the API when present, else its severity at face value. */
function bandOf(f: PreviewFinding): Band {
  if (f.band && severityMap.BAND_ORDER.includes(f.band)) return f.band;
  return f.severity === "error" ? "blocking" : f.severity;
}

// The curl installer reads the Action's repository: printed only while it is
// public. Until then the card prints the CLI line, which runs from npm in any CI.
const CI_CMD = distribution.actionPublic ? INSTALL_SCRIPT_CMD : CLI_QUICK_COMMAND;

// Terminal-style summaries and commands stay dark panels.
const PANEL = "rounded-xl bg-panel text-panel-foreground border border-panel-border overflow-hidden";
const PANEL_HEAD = "px-5 py-3 border-b border-panel-border bg-panel-alt flex items-center justify-between";
const CMD_ROW = "rounded-lg bg-panel border border-panel-border px-4 py-3 font-mono text-xs text-emerald-300 flex items-start justify-between gap-3";

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  function copy() {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }
  return (
    <button type="button" onClick={copy} className="shrink-0 text-panel-muted hover:text-panel-foreground transition-colors mt-0.5" title="Copy" aria-label="Copy">
      {copied ? (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      ) : (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="9" y="9" width="13" height="13" rx="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </svg>
      )}
    </button>
  );
}

interface Props {
  result: PreviewResult;
  repoUrl: string;
  onTryAnother: (url: string) => void;
  exampleRepos: { label: string; url: string; note: string }[];
}

export function PreviewResults({ result, repoUrl, onTryAnother, exampleRepos }: Props) {
  // owner/repo for the badge: from the scan result when the engine echoed
  // it, else parsed from the URL the user typed. Null → no badge block.
  const repoSlug = (() => {
    const fromResult = typeof result.repo === "string" ? result.repo.trim() : "";
    const fromUrl = (repoUrl.match(/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#]|$)/) || []).slice(1, 3).join("/");
    const slug = /^[\w.-]+\/[\w.-]+$/.test(fromResult) ? fromResult : fromUrl;
    return /^[\w.-]+\/[\w.-]+$/.test(slug) ? slug : null;
  })();
  const badgeImage = repoSlug ? badgeImageUrl(repoSlug) : "";
  const badgeMarkdown = repoSlug ? badgeEmbedMarkdown(repoSlug) : "";
  const hasErrors = result.findings?.some((f) => f.severity === "error");
  const issueCount = result.total ?? 0;
  // A preview the budget cut short: the engine's sentence, never "[PASS]" or
  // "all clear" (GT-3.12). An answer with no `partial` is not claimed cut.
  const cut = result.partial && (result.partial.status === "PARTIAL" || result.partial.status === "NOT_CHECKED") ? result.partial : null;
  // What ran, counted from the API's own list; until 2026-10-15 this card
  // typed "4 modules" while the engine ran three.
  const runCount = result.modulesRun?.length;
  const modulesRunLabel = typeof runCount === "number"
    ? `${runCount} module${runCount === 1 ? "" : "s"}`
    : "the modules that ran";

  return (
    <div className="space-y-5">

      {/* Summary — terminal style */}
      <div className={PANEL}>
        <div className="flex items-center gap-1.5 px-4 py-3 border-b border-panel-border bg-panel-alt">
          <div className="w-3 h-3 rounded-full bg-danger/80" />
          <div className="w-3 h-3 rounded-full bg-warning/80" />
          <div className="w-3 h-3 rounded-full bg-success/80" />
          <span className="ml-3 text-xs text-panel-muted font-mono">scan complete</span>
        </div>
        <div className="p-5">
          <div className="flex items-start justify-between gap-4 mb-5">
            <div className="min-w-0">
              <p className="font-mono text-sm font-semibold text-panel-foreground truncate">{result.repo}</p>
              <p className="text-xs text-panel-muted mt-0.5 font-mono">
                {result.durationMs != null ? `${(result.durationMs / 1000).toFixed(1)}s` : ""} · {FREE_SUITE_LABEL} · {modulesRunLabel}
              </p>
            </div>
            <div className="text-right shrink-0">
              <div className={`text-3xl font-bold font-mono ${issueCount === 0 ? (cut ? "text-panel-muted" : "text-emerald-400") : "text-red-400"}`}>
                {issueCount}
              </div>
              <div className="text-xs text-panel-muted">issues found</div>
            </div>
          </div>
          <div className="space-y-1.5 font-mono text-sm">
            {result.moduleSummary?.map((m) => (
              <div key={m.module} className="flex items-center gap-3">
                <span className={`shrink-0 ${m.status === "passed" ? "text-emerald-400" : m.status === "failed" ? "text-red-400" : "text-panel-muted"}`}>
                  {m.status === "passed" ? "[PASS]" : m.status === "failed" ? "[FAIL]" : "[ -- ]"}
                </span>
                <span className={`${m.status === "passed" ? "text-emerald-300/80" : m.status === "failed" ? "text-red-300/80" : "text-panel-muted"}`}>
                  {moduleLabel(m.module)}
                </span>
                {m.issues > 0 && (
                  <span className="ml-auto text-red-400 font-bold">{m.issues} issue{m.issues !== 1 ? "s" : ""}</span>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      {cut && (
        <div role="status" data-preview-cut={cut.status} className="rounded-xl border border-border section-alt p-5">
          <p className="font-mono text-foreground font-semibold mb-1">
            {cut.status === "NOT_CHECKED" ? "[NOT CHECKED]" : "[PARTIAL]"} — not a pass
          </p>
          {cut.sentence && <p className="text-sm text-muted">{cut.sentence}</p>}
        </div>
      )}

      {/* Findings */}
      {(result.findings?.length ?? 0) > 0 ? (
        <div className="card overflow-hidden">
          <div className="px-5 py-3 border-b border-border section-alt flex items-center justify-between">
            <span className="text-xs font-mono text-muted">
              {result.truncated
                ? `showing top ${result.findings!.length} of ${result.total} findings`
                : `${result.findings!.length} finding${result.findings!.length !== 1 ? "s" : ""}`}
            </span>
            {result.truncated && (
              <span className="text-xs text-warning font-mono">{result.total! - result.findings!.length} more hidden</span>
            )}
          </div>
          <div className="divide-y divide-border">
            {result.findings!.map((f, i) => {
              const band = severityMap.bandInfo(bandOf(f));
              return (
                <div key={i} className="px-5 py-4" data-finding-band={band.band}>
                  <div className="flex items-start gap-3">
                    <StateGlyph state={band.glyphState} label={band.word} className="shrink-0 text-xs font-mono" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap mb-1">
                        <span className="text-xs text-accent">{moduleLabel(f.module)}</span>
                        {f.file && (
                          <span className="text-xs font-mono text-muted truncate">
                            {f.file}{f.line != null ? `:${f.line}` : ""}
                          </span>
                        )}
                        <FindingWrong rule={f.module} file={f.file} tier="quick" className="ml-auto" />
                      </div>
                      <p className="text-sm text-foreground leading-snug">{f.message}</p>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : cut ? null : (
        <div className="rounded-xl bg-success/5 border border-success/20 p-6 text-center">
          <p className="font-mono text-success font-semibold mb-1">[PASS] {modulesRunLabel} — no issues found</p>
          <p className="text-sm text-muted mt-2">
            The {FREE_SUITE_LABEL} ran {modulesRunLabel}.
            <SalesGate closed={null}>
              {" "}Full scan ($99) runs the {HOSTED_FULL_SCAN_MODULES}-module repository suite (of the {TOTAL_MODULES}-module engine) — security, supply chain, auth flaws, CI hardening.
            </SalesGate>
          </p>
        </div>
      )}

      {/* One question, once per repo — a bad answer reaches us before a review site. */}
      <ScanFeedback surface="preview" tier="quick" contextKey={result.repo || repoUrl} />

      {/* Upsell: truncated */}
      {result.truncated && (
        <div className="card-highlight p-6">
          <p className="font-semibold text-foreground mb-1">
            {result.total! - result.findings!.length} more issue{result.total! - result.findings!.length !== 1 ? "s" : ""} not shown
          </p>
          <p className="text-sm text-muted mb-4">{result.nextStep?.message}</p>
          <SalesGate closed={<SalesClosedNote className="mb-4" />}>
            <div className="mb-3">
              <Link href="/#pricing" className="btn-cta inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-xl">
                See full results — from $29 →
              </Link>
            </div>
          </SalesGate>
          <div className="flex flex-wrap gap-3">
            <Link href="/playground" className="btn-secondary inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-xl">
              Scan another repo →
            </Link>
          </div>
        </div>
      )}

      {/* Upsell: all clear — a paid prompt, so only while sales are open. */}
      {!result.truncated && issueCount === 0 && !cut && (
        <SalesGate closed={null}>
        <div className="card p-6">
          <p className="font-semibold text-foreground mb-1">{FREE_SUITE_LABEL}: all clear.</p>
          <p className="text-sm text-muted mb-4">
            {modulesRunLabel} checked. Full scan ($99) runs the {HOSTED_FULL_SCAN_MODULES}-module repository suite (of the {TOTAL_MODULES}-module engine) — security, supply chain, auth flaws, CI hardening.
          </p>
          <Link href="/#pricing" className="btn-cta inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-xl">
            Run full scan — $99 →
          </Link>
        </div>
        </SalesGate>
      )}

      {/* Upsell: errors found — a paid prompt, so only while sales are open. */}
      {hasErrors && !result.truncated && (
        <SalesGate closed={null}>
        <div className="rounded-xl bg-danger/5 border border-danger/20 p-6">
          <p className="font-semibold text-danger mb-1">Real issues found — these need fixing.</p>
          <p className="text-sm text-muted mb-4">
            Scan + Fix ($199) opens a pull request with fixes written, pair-reviewed, and regression-tested. You review, you merge.
          </p>
          <Link href="/#pricing" className="btn-cta inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-xl">
            Fix these issues — Scan + Fix $199 →
          </Link>
        </div>
        </SalesGate>
      )}

      {/* Add to CI */}
      <div className="card overflow-hidden">
        <div className="px-5 py-3 border-b border-border section-alt flex items-center justify-between">
          <span className="text-xs font-mono text-muted">add to your CI</span>
          <span className="text-xs text-accent font-mono">~30 seconds</span>
        </div>
        <div className="p-5 space-y-4">
          <p className="text-sm text-foreground-secondary">
            Run this against <em>your</em> repo on every push.{" "}
            {distribution.actionPublic
              ? "One curl command drops the workflow, pre-push hook, and protection marker."
              : "Add this line to any CI pipeline; it needs nothing but npm."}
          </p>
          <div className={CMD_ROW}>
            <span className="break-all">{CI_CMD}</span>
            <CopyButton text={CI_CMD} />
          </div>
          <p className="text-xs text-muted">
            Or install the{" "}
            <Link href="/github/setup" className="text-accent hover:underline">GitHub App</Link>
            {" "}for automatic scanning on every push and PR.
          </p>
        </div>
      </div>

      {/* Your badge — the end of the free scan is a README badge (the Fifty,
          move 36): a permanent backlink someone else maintains, and the one
          artefact of this scan that keeps working after the tab closes. */}
      {repoSlug && (
        <div className="card overflow-hidden">
          <div className={`${PANEL_HEAD} bg-transparent border-border section-alt`}>
            <span className="text-xs font-mono text-muted">your badge</span>
            <span className="text-xs text-accent font-mono">updates after every scan</span>
          </div>
          <div className="p-5 space-y-4">
            <p className="text-sm text-foreground-secondary">
              Put <span className="font-mono text-foreground">{repoSlug}</span>&rsquo;s live GateTest grade in its README. It reads
              &ldquo;not scanned&rdquo; until a full scan is on record, then shows the grade and issue count.
            </p>
            <div className="flex items-center gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element -- SVG from our own badge origin */}
              <img src={badgeImage} alt={`GateTest badge for ${repoSlug}`} height={20} />
            </div>
            <div className={CMD_ROW}>
              <span className="break-all">{badgeMarkdown}</span>
              <CopyButton text={badgeMarkdown} />
            </div>
            <p className="text-xs text-muted">
              Markdown shown; HTML and reStructuredText embeds are on the{" "}
              <Link href="/badge" className="text-accent hover:underline">badge page</Link>.
            </p>
          </div>
        </div>
      )}

      {/* Try another */}
      <div className="pt-2">
        <p className="text-xs text-muted uppercase tracking-wider font-medium mb-3">Try another</p>
        <div className="flex flex-wrap gap-2">
          {exampleRepos.filter((ex) => !repoUrl.includes(ex.label)).map((ex) => (
            <button
              key={ex.url}
              type="button"
              onClick={() => onTryAnother(ex.url)}
              className="text-xs font-mono px-3 py-1.5 rounded-lg bg-[var(--surface-solid)] border border-border text-foreground-secondary hover:text-foreground hover:border-accent/50 transition-all"
            >
              {ex.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
