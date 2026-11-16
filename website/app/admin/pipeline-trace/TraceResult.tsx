"use client";

/**
 * What a finished trace says: the verdict, the chain, the commits stuck
 * between source and deploy, the per-stage details and the markdown summary
 * with its copy buttons.
 */

import { useState } from "react";
import { humanAge } from "./formatters";
import { copyText } from "../../lib/clipboard";
import { GapArrow, StageBox, STATUS_GLYPH, STATUS_TEXT } from "./StageFlow";
import { traceCopyAll } from "./trace-copy";
import { DIVERGENCE_LABEL, STAGE_ORDER, type Confidence, type Layer, type Stage, type TraceResponse } from "./types";

const LAYER_BADGE: Record<Layer, string> = {
  source: "bg-blue-100 text-blue-800",
  ci: "bg-purple-100 text-purple-800",
  deploy: "bg-orange-100 text-orange-800",
  live: "bg-amber-100 text-amber-800",
  edge: "bg-pink-100 text-pink-800",
  synced: "bg-[var(--gt-admin-sel)] text-[var(--gt-admin-sky)]",
  unknown: "bg-gray-100 text-gray-700",
};

const CONFIDENCE_BADGE: Record<Confidence, string> = {
  high: "bg-[var(--gt-admin-sel)] text-[var(--gt-admin-sky)]",
  medium: "bg-amber-100 text-amber-800",
  low: "bg-gray-100 text-gray-600",
};

export function TraceResult({ result, onError }: { result: TraceResponse; onError: (message: string) => void }) {
  const [copied, setCopied] = useState<false | "markdown" | "all">(false);
  // Per-stage details accordion, keyed by stage name.
  const [expandedDetails, setExpandedDetails] = useState<Record<string, boolean>>({});
  const setError = onError;

  const handleCopyMarkdown = async () => {
    if (!result) return;
    const copied = await copyText(result.markdown);
    if (copied.ok) {
      setCopied("markdown");
      setTimeout(() => setCopied(false), 1500);
    } else {
      setError("Clipboard write failed — long-press to copy manually.");
    }
  };


  // "Copy all" — flattens verdict + every stage + details into plain text.
  const handleCopyAll = async () => {
    if (!result) return;
    const copied = await copyText(traceCopyAll(result));
    if (copied.ok) {
      setCopied("all");
      setTimeout(() => setCopied(false), 1500);
    } else {
      setError("Clipboard write failed — long-press to copy manually.");
    }
  };

  // Order stages by canonical pipeline order (orchestrator may be unordered).
  const orderedStages: Stage[] = result
    ? STAGE_ORDER.map((name) => result.stages.find((s) => s.name === name)).filter(
        (s): s is Stage => Boolean(s),
      )
    : [];

  return (
          <div className="space-y-6">
            {/* Verdict card */}
            <article className="rounded-xl border border-gray-200 bg-white shadow-sm p-5 sm:p-6">
              <div className="flex flex-wrap items-center gap-2 mb-3">
                <span
                  className={`inline-block px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wider ${LAYER_BADGE[result.verdict.layer]}`}
                >
                  {result.verdict.layer}
                </span>
                <span
                  className={`inline-block px-3 py-1 rounded-full text-xs font-semibold uppercase tracking-wider ${CONFIDENCE_BADGE[result.verdict.confidence]}`}
                >
                  {result.verdict.confidence} confidence
                </span>
                <span className="inline-block px-3 py-1 rounded-full text-xs font-semibold uppercase tracking-wider bg-gray-100 text-gray-700">
                  {DIVERGENCE_LABEL[result.verdict.divergencePoint]}
                </span>
                <span className="text-xs text-gray-400 ml-auto">
                  {(result.durationMs / 1000).toFixed(1)}s
                </span>
              </div>
              <h2 className="text-xl sm:text-2xl font-bold leading-snug mb-3 text-gray-900">
                {result.verdict.headline}
              </h2>
              <p className="text-sm text-gray-700 leading-relaxed mb-4 whitespace-pre-wrap">
                {result.verdict.rationale}
              </p>
              <div className="rounded-lg border border-[var(--gt-admin-lit-line)] bg-[var(--gt-admin-sel)] p-3">
                <div className="text-2xs uppercase tracking-wider text-[var(--gt-admin-sky)] font-bold mb-1">Recommended next</div>
                <div className="text-sm text-gray-900 leading-relaxed whitespace-pre-wrap">
                  {result.verdict.recommendedNext}
                </div>
              </div>
            </article>

            {/* Pipeline visualisation — horizontal on md+, vertical on mobile */}
            <article className="rounded-xl border border-gray-200 bg-white shadow-sm p-4 sm:p-6">
              <header className="mb-4">
                <span className="text-xs uppercase tracking-wider font-bold text-gray-700">Pipeline flow</span>
              </header>
              <div className="flex flex-col md:flex-row md:items-stretch md:gap-0 gap-0">
                {orderedStages.map((stage, idx) => {
                  const isLast = idx === orderedStages.length - 1;
                  const next = orderedStages[idx + 1];
                  return (
                    <div key={stage.name} className="flex flex-col md:flex-row md:flex-1 md:items-stretch">
                      <StageBox stage={stage} />
                      {!isLast && <GapArrow a={stage} b={next} />}
                    </div>
                  );
                })}
              </div>
            </article>

            {/* Commit delta — shows commits stuck between deploy and source */}
            {result.commitDelta && result.commitDelta.behind > 0 && (
              <article className="rounded-xl border border-amber-200 bg-amber-50 shadow-sm p-4 sm:p-5">
                <header className="flex items-center gap-2 mb-3">
                  <span className="inline-block w-2 h-2 rounded-full bg-amber-500" />
                  <span className="text-xs uppercase tracking-wider font-bold text-amber-800">
                    {result.commitDelta.behind} commit{result.commitDelta.behind !== 1 ? "s" : ""} stuck in pipeline
                  </span>
                </header>
                <p className="text-xs text-amber-700 mb-3 leading-relaxed">
                  These commits are on the source branch but have not yet reached the deployed version.
                </p>
                <ul className="space-y-1.5">
                  {result.commitDelta.commits.map((c) => (
                    <li key={c.sha} className="flex items-start gap-2 text-xs">
                      <span className="font-mono text-amber-600 bg-amber-100 px-1.5 py-0.5 rounded text-2xs shrink-0">{c.sha}</span>
                      <span className="text-gray-800 break-words">{c.message}</span>
                      {c.author && <span className="text-gray-400 shrink-0 hidden sm:inline">— {c.author}</span>}
                    </li>
                  ))}
                </ul>
              </article>
            )}

            {/* Per-stage details accordion */}
            <article className="rounded-xl border border-gray-200 bg-white shadow-sm p-4 sm:p-5">
              <header className="mb-3">
                <span className="text-xs uppercase tracking-wider font-bold text-gray-700">Per-stage details</span>
              </header>
              <div className="divide-y divide-gray-100">
                {orderedStages.map((stage) => {
                  const isOpen = Boolean(expandedDetails[stage.name]);
                  const hasDetails = stage.state.details && stage.state.details.length > 0;
                  return (
                    <div key={stage.name} className="py-2">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedDetails((s) => ({ ...s, [stage.name]: !s[stage.name] }))
                        }
                        className="w-full flex items-center justify-between text-left text-sm hover:bg-gray-50 rounded px-2 py-1.5 transition-colors"
                      >
                        <span className="flex items-center gap-2">
                          <span className="text-2xs uppercase tracking-wider font-bold text-gray-700 w-16">
                            {stage.name}
                          </span>
                          <span className={`text-xs font-semibold ${STATUS_TEXT[stage.status]}`}>
                            {STATUS_GLYPH[stage.status]} {stage.status}
                          </span>
                          {!hasDetails && (
                            <span className="text-2xs text-gray-400 italic ml-2">no details</span>
                          )}
                        </span>
                        <span className="text-xs text-gray-400">{isOpen ? "−" : "+"}</span>
                      </button>
                      {isOpen && (
                        <div className="px-2 pb-2 pt-1">
                          {hasDetails ? (
                            <ul className="space-y-1">
                              {stage.state.details!.map((d, i) => (
                                <li key={i} className="text-xs text-gray-700 font-mono break-words">
                                  {d}
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <div className="text-xs text-gray-400 italic">No additional details for this stage.</div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </article>

            {/* Markdown summary + copy buttons */}
            <article className="rounded-xl border border-gray-200 bg-white shadow-sm p-4 sm:p-5">
              <header className="flex items-center justify-between mb-3">
                <span className="text-xs uppercase tracking-wider font-bold text-gray-700">Markdown summary</span>
                <div className="flex items-center gap-2">
                  <button
                    onClick={handleCopyAll}
                    className="px-3 py-1.5 btn-primary rounded-md text-xs font-semibold border border-[var(--gt-admin-lacquer-line)] transition-colors"
                    title="Copy verdict + every stage + every stage's details as plain text"
                  >
                    {copied === "all" ? "Copied ✓" : "Copy all"}
                  </button>
                  <button
                    onClick={handleCopyMarkdown}
                    className="px-3 py-1.5 bg-[var(--gt-admin-sel)] hover:bg-[var(--gt-admin-hover)] text-[var(--gt-admin-sky)] rounded-md text-xs font-medium border border-[var(--gt-admin-lit-line)] transition-colors"
                    title="Copy the markdown summary verbatim"
                  >
                    {copied === "markdown" ? "Copied ✓" : "Copy markdown"}
                  </button>
                </div>
              </header>
              <pre className="text-xs text-gray-700 leading-relaxed whitespace-pre-wrap break-words font-mono bg-gray-50 border border-gray-200 rounded-lg p-3 max-h-96 overflow-auto">
                {result.markdown}
              </pre>
            </article>
          </div>
  );
}
