/**
 * Mark, MarkSprite, StatusLabel — the console's status marks
 * (docs/admin-audit/05-synthesis.md §2 "Marks", §3).
 *
 * One SVG sprite, one optical size (12×12, currentColor), rendered once by
 * the admin layout. A Mark is always `aria-hidden` and always sits beside a
 * word: the word is what a screen reader hears and what a colour-blind
 * reader reads. Replaces the per-tab status pills and emoji.
 *
 * Server-safe: no hooks, no "use client" — usable from server and client
 * components alike.
 */

import type { ReactNode } from "react";
import { MARKS, markSymbolId, type MarkKind } from "./marks";

const SHAPES: Record<MarkKind, ReactNode> = {
  blocker: <rect x="1.5" y="1.5" width="9" height="9" rx="1" fill="currentColor" />,
  high: <path d="M6 .4 11.6 6 6 11.6.4 6z" fill="currentColor" />,
  medium: (
    <>
      <circle cx="6" cy="6" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M6 1.4a4.6 4.6 0 0 0 0 9.2z" fill="currentColor" />
    </>
  ),
  low: <circle cx="6" cy="6" r="4.4" fill="none" stroke="currentColor" strokeWidth="1.4" />,
  pass: <circle cx="6" cy="6" r="5" fill="url(#gt-mk-orb)" />,
  notrun: <circle cx="6" cy="6" r="4.4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2.3 1.9" />,
  failed: <rect x="4.5" y=".5" width="3" height="11" fill="currentColor" />,
};

/** Defines every mark once per page. Mounted by admin/layout.tsx. */
export function MarkSprite() {
  return (
    <svg width="0" height="0" aria-hidden="true" focusable="false" className="gt-mk-sprite">
      <defs>
        {/* The orb of DESIGN.md: a radial gradient lit at 32% 28% of the 12 unit box, stops from the orb tokens. */}
        <radialGradient id="gt-mk-orb" gradientUnits="userSpaceOnUse" cx="3.84" cy="3.36" r="11.9">
          <stop offset="0" style={{ stopColor: "var(--gt-admin-orb-hi)" }} />
          <stop offset="0.48" style={{ stopColor: "var(--gt-admin-orb-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--gt-admin-orb-lo)" }} />
        </radialGradient>
      </defs>
      {(Object.keys(SHAPES) as MarkKind[]).map((kind) => (
        <symbol key={kind} id={markSymbolId(kind)} viewBox="0 0 12 12">
          {SHAPES[kind]}
        </symbol>
      ))}
    </svg>
  );
}

/** One mark. Decorative by contract — put the word next to it. */
export function Mark({ kind, className }: { kind: MarkKind; className?: string }) {
  return (
    <svg
      className={`gt-mk${className ? ` ${className}` : ""}`}
      data-mark={kind}
      width="12"
      height="12"
      viewBox="0 0 12 12"
      aria-hidden="true"
      focusable="false"
    >
      <use href={`#${markSymbolId(kind)}`} />
    </svg>
  );
}

/**
 * Mark + word. The word defaults to the mark's own label ("Blocker",
 * "Not run"); pass children to say something more specific ("Stale",
 * "3 open"). Blocker labels are weight 600; Low and Not run are muted.
 */
export function StatusLabel({ kind, children, className }: { kind: MarkKind; children?: ReactNode; className?: string }) {
  return (
    <span className={`gt-sev${className ? ` ${className}` : ""}`} data-mark={kind}>
      <Mark kind={kind} />
      <span>{children ?? MARKS[kind].label}</span>
    </span>
  );
}
