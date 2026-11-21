import { StateGlyph } from "@/app/components/StateGlyph";

/**
 * Who judged a free-scan result and what it shows for the grade. One home for
 * the two decisions the playground makes about a finished run: a run the engine
 * did not judge (the runTier fallback) and a run the time budget cut short
 * (GT-3.12) both carry NO grade, only the reason. The grade itself is decided
 * server-side by lib/scan-grade.js; this draws it and refuses to dress either
 * case as a pass. Proven by rendering in tests/gt-3-12-part2-budget-everywhere.test.js.
 */

export type CutPartial = { status: "PARTIAL" | "NOT_CHECKED"; sentence?: string } | null | undefined;

/** Grey when there is no grade to show — never a colour that reads as a pass. */
export const NO_GRADE_COLOR = "#6b7280";

/** The cut notice's source; a result with no `partial` (a link signed before it existed) is not claimed cut. */
export function cutOf(partial: CutPartial): { status: "PARTIAL" | "NOT_CHECKED"; sentence?: string } | null {
  return partial && (partial.status === "PARTIAL" || partial.status === "NOT_CHECKED") ? partial : null;
}

/** Doctrine #6: `engine` present and not "cli" means a fallback scanner ran. */
export function notEngine(engine: string | null | undefined): boolean {
  return Boolean(engine && engine !== "cli");
}

/**
 * "N of M modules ran. The rest are not in the free suite." A cut run drops it:
 * for a run the time budget cut, "the rest are not in the suite" would be false
 * (some in-suite modules never started), and the cut notice says what happened.
 */
export function ModulesRanNote({ ran, total, cut, suiteLabel }: { ran: number; total?: number; cut: ReturnType<typeof cutOf>; suiteLabel: string }) {
  if (!total || cut) return null;
  return (
    <p className="text-xs text-muted">
      {ran} of {total} modules ran. The rest are not in the {suiteLabel}.
    </p>
  );
}

export function VerdictNotices({ notEngine: fromFallback, engineNote, cut }: { notEngine: boolean; engineNote?: string | null; cut: ReturnType<typeof cutOf> }) {
  return (
    <>
      {fromFallback && (
        <div role="status" data-engine-verdict="not-engine" className="rounded-xl border border-border section-alt px-4 py-3 space-y-1">
          <p className="text-sm font-bold text-foreground">
            <StateGlyph state="notChecked" label="Cannot tell — not the engine" />
          </p>
          <p className="text-xs text-muted">
            {engineNote ?? "A fallback scanner ran this scan, not the engine, so no grade is given. Its findings are listed below; they are not the engine's verdict."}
          </p>
        </div>
      )}
      {cut && (
        <div role="status" data-engine-verdict="cut" className="rounded-xl border border-border section-alt px-4 py-3 space-y-1">
          <p className="text-sm font-bold text-foreground">
            <StateGlyph state="notChecked" label={cut.status === "NOT_CHECKED" ? "Not checked — not a pass" : "Partial scan — not a pass"} />
          </p>
          {cut.sentence && <p className="text-xs text-muted">{cut.sentence}</p>}
        </div>
      )}
    </>
  );
}

export function GradeRing({ grade: rawGrade, score: rawScore, color: gradeColor, notEngine: fromFallback, animating }: { grade: string; score: number | null; color?: string; notEngine?: boolean; animating: boolean }) {
  // A run the engine did not judge has no grade, whatever the payload carries.
  const grade = fromFallback ? "—" : rawGrade;
  const score = fromFallback ? null : rawScore;
  const color = (fromFallback ? NO_GRADE_COLOR : gradeColor) || NO_GRADE_COLOR;
  const pct   = animating || typeof score !== "number" ? 0 : Math.max(4, score);
  const r     = 54;
  const circ  = 2 * Math.PI * r;
  const dash  = (pct / 100) * circ;

  return (
    <div className="flex flex-col items-center gap-2">
      <div className="relative w-36 h-36">
        <svg width="144" height="144" viewBox="0 0 144 144" className="rotate-[-90deg]">
          <circle cx="72" cy="72" r={r} fill="none" stroke="var(--border)" strokeWidth="12" />
          <circle
            cx="72" cy="72" r={r}
            fill="none"
            stroke={color}
            strokeWidth="12"
            strokeDasharray={`${circ}`}
            strokeDashoffset={circ - dash}
            strokeLinecap="round"
            style={{ transition: "stroke-dashoffset 1.2s cubic-bezier(0.22,1,0.36,1)" }}
          />
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="font-display text-5xl font-semibold" style={{ color, lineHeight: 1 }}>{grade}</span>
          <span className="text-sm font-semibold text-foreground-secondary mt-1">
            {typeof score !== "number" ? "not checked" : `${score}/100`}
          </span>
        </div>
      </div>
      <p className="text-xs text-muted font-mono uppercase tracking-widest">Health Score</p>
    </div>
  );
}
