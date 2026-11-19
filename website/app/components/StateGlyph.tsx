import type { ReactNode } from "react";
import "./state-glyph.css";

/**
 * StateGlyph — the ONE status mark (onboarding audit 2026-10-08, §3 legend;
 * owner design law). Meaning is carried by SHAPE, fill and weight; the gloss
 * of DESIGN.md section 4 only finishes it (state-glyph.css: a lit blue orb
 * for a pass, a lit amber square for a blocking finding, a ring for not
 * checked), and every glyph is printed with its word beside it:
 *
 *   ●  pass         the one place the accent appears; a glossy blue orb
 *   ■  blocking     solid square, word at weight 600
 *   ◆  high         solid diamond
 *   ◐  medium       half-filled circle
 *   ○  low          open circle, muted
 *   ◌  notChecked   dashed ring: not run, or cannot tell
 *   ⊠  failed       crossed square: the check itself did not run
 *   –  queued       a dash
 *   ◠  running      an open arc: started, not finished (turns only when
 *                   the visitor allows motion; still under reduced motion)
 *   ⦸  unavailable  slashed circle: a closed door, not a not-checked ring
 *
 * The mark is aria-hidden; the word is the accessible text. Colours are
 * tokens (state-glyph.css), never a literal. Pass and blocking are drawn by
 * CSS (a gradient needs no SVG defs, so the same mark renders on the server).
 */
export type GlyphState =
  | "pass"
  | "blocking"
  | "high"
  | "medium"
  | "low"
  | "notChecked"
  | "failed"
  | "queued"
  | "running"
  | "unavailable";

export const GLYPH_WORD: Record<GlyphState, string> = {
  pass: "passed",
  blocking: "blocking",
  high: "high",
  medium: "medium",
  low: "low",
  notChecked: "not checked",
  failed: "failed to run",
  queued: "queued",
  running: "running",
  unavailable: "not available yet",
};

const STROKE = { fill: "none", stroke: "currentColor", strokeWidth: 1.6 } as const;

function Shape({ state }: { state: GlyphState }) {
  switch (state) {
    case "pass":
    case "blocking":
      return null; // drawn by CSS, see StateGlyph below
    case "high":
      return <path d="M8 2.2 13.8 8 8 13.8 2.2 8z" fill="currentColor" />;
    case "medium":
      return (
        <>
          <circle cx="8" cy="8" r="5.2" {...STROKE} />
          <path d="M8 2.8a5.2 5.2 0 0 0 0 10.4z" fill="currentColor" />
        </>
      );
    case "low":
      return <circle cx="8" cy="8" r="5.2" {...STROKE} />;
    case "notChecked":
      return <circle cx="8" cy="8" r="5.5" {...STROKE} strokeDasharray="2.4 2" />;
    case "failed":
      return (
        <>
          <rect x="2.5" y="2.5" width="11" height="11" rx="1" {...STROKE} />
          <path d="M5.5 5.5l5 5M10.5 5.5l-5 5" {...STROKE} strokeLinecap="round" />
        </>
      );
    case "queued":
      return <path d="M3 8h10" {...STROKE} strokeWidth={2} strokeLinecap="round" />;
    case "running":
      return <path d="M2.5 8a5.5 5.5 0 0 1 11 0" {...STROKE} strokeWidth={2} strokeLinecap="round" />;
    case "unavailable":
      return (
        <>
          <circle cx="8" cy="8" r="5.5" {...STROKE} />
          <path d="M4.2 11.8l7.6-7.6" {...STROKE} strokeLinecap="round" />
        </>
      );
  }
}

export function StateGlyph({
  state,
  label,
  className = "",
}: {
  state: GlyphState;
  /** The word beside the glyph. Defaults to the state's own word; never empty. */
  label?: ReactNode;
  className?: string;
}) {
  const drawn = state === "pass" || state === "blocking";
  return (
    <span className={`sg inline-flex items-center gap-1.5 ${className}`} data-glyph={state}>
      {drawn ? (
        <span className={`sg-mark ${state === "pass" ? "sg-orb" : "sg-square"}`} aria-hidden="true" />
      ) : (
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" className={`sg-mark sg-${state} shrink-0 ${state === "running" ? "motion-safe:animate-spin" : ""}`}>
          <Shape state={state} />
        </svg>
      )}
      <span className={state === "blocking" ? "font-semibold" : ""}>
        {label ?? GLYPH_WORD[state]}
      </span>
    </span>
  );
}
