/**
 * The pieces of the pipeline chain: one box per stage and the arrow between
 * two neighbours that says whether they sit on the same SHA.
 */

import { humanAge, conclusionClass } from "./formatters";
import type { Stage, StageStatus } from "./types";

const STATUS_DOT: Record<StageStatus, string> = {
  "in-sync": "bg-[image:var(--gt-admin-orb)]",
  ahead: "bg-purple-500",
  behind: "bg-red-500",
  unknown: "bg-gray-400",
};

const STATUS_GLYPH: Record<StageStatus, string> = {
  "in-sync": "✓",
  ahead: "↑",
  behind: "↓",
  unknown: "?",
};

const STATUS_TEXT: Record<StageStatus, string> = {
  "in-sync": "text-[var(--gt-admin-sky)]",
  ahead: "text-purple-700",
  behind: "text-red-700",
  unknown: "text-gray-500",
};

function GapArrow({ a, b }: { a: Stage | undefined; b: Stage | undefined }) {
  let colour = "text-gray-400";
  let label = "unknown";
  if (a && b) {
    const sameSha = a.state.sha && b.state.sha && a.state.sha === b.state.sha;
    if (sameSha) { colour = "text-[var(--gt-admin-sky)]"; label = "in sync"; }
    else if (a.state.sha && b.state.sha) { colour = "text-red-600"; label = `${b.name} on older SHA`; }
  }
  return (
    <div className={`flex md:flex-col items-center justify-center text-center ${colour} px-1 md:px-0 py-2 md:py-0`}>
      <span className="text-2xl font-bold md:rotate-90 md:my-1" aria-hidden="true">→</span>
      <span className="text-2xs uppercase tracking-wider font-semibold whitespace-nowrap ml-2 md:ml-0">{label}</span>
    </div>
  );
}

function StageBox({ stage }: { stage: Stage }) {
  return (
    <div className="flex-1 rounded-lg border border-gray-200 bg-gray-50 p-3 sm:p-4 flex flex-col">
      <div className="flex items-center justify-between mb-2">
        <span className="text-2xs uppercase tracking-wider font-bold text-gray-700">{stage.name}</span>
        <span
          className={`inline-flex items-center gap-1 text-xs font-semibold ${STATUS_TEXT[stage.status]}`}
          title={stage.comparedTo ? `compared to ${stage.comparedTo}` : undefined}
        >
          <span className={`inline-block w-2 h-2 rounded-full ${STATUS_DOT[stage.status]}`} aria-label={stage.status} />
          <span>{STATUS_GLYPH[stage.status]}</span>
          <span>{stage.status}</span>
        </span>
      </div>
      {!stage.state.ok && stage.state.error && (
        <div className="text-2xs text-red-600 mb-2 break-words">{stage.state.error}</div>
      )}
      <div className="space-y-1 text-xs">
        <div className="flex items-baseline gap-2">
          <span className="text-gray-500">sha</span>
          <span className="font-mono text-gray-900">{stage.state.shortSha || (stage.state.sha ? stage.state.sha.slice(0, 7) : "—")}</span>
        </div>
        <div className="flex items-baseline gap-2">
          <span className="text-gray-500">age</span>
          <span className="text-gray-900">{humanAge(stage.state.ageMinutes)}</span>
        </div>
        {stage.name === "ci" && stage.state.conclusion && (
          <div className="flex items-baseline gap-2">
            <span className="text-gray-500">conclusion</span>
            <span className={`font-semibold ${conclusionClass(stage.state.conclusion)}`}>{stage.state.conclusion}</span>
          </div>
        )}
        {stage.name === "deploy" && stage.state.state && (
          <div className="flex items-baseline gap-2">
            <span className="text-gray-500">state</span>
            <span className={`font-semibold ${conclusionClass(stage.state.state)}`}>{stage.state.state}</span>
          </div>
        )}
        {stage.name === "live" && stage.state.details && stage.state.details.length > 0 && (
          <ul className="space-y-0.5 mt-1">
            {stage.state.details.slice(0, 3).map((d, i) => (
              <li key={i} className="text-2xs text-gray-600 break-words font-mono">{d.length > 60 ? `${d.slice(0, 60)}…` : d}</li>
            ))}
          </ul>
        )}
      </div>
      {stage.state.url && (
        <a href={stage.state.url} target="_blank" rel="noopener noreferrer"
          className="mt-3 inline-block text-xs text-[var(--gt-admin-sky)] hover:text-[var(--gt-admin-white)] font-semibold">
          View &rarr;
        </a>
      )}
    </div>
  );
}

export { GapArrow, StageBox, STATUS_GLYPH, STATUS_TEXT };
