"use client";

import { createContext, useContext, type ReactNode } from "react";
import { useSalesGate, type SalesGateState } from "./useSalesStatus";
import { SALES_GLYPH, SALES_PAUSED_LINE, SALES_UNKNOWN_LINE } from "@/app/lib/sales-pause";

/** A gate that is known not to be selling: paused, or cannot tell. */
type ClosedGate = Extract<SalesGateState, { state: "paused" } | { state: "unknown" }>;

/** The closed state, handed to whatever a `<SalesGate>` renders in place of its prompt. */
const ClosedGateContext = createContext<ClosedGate | null>(null);

/**
 * The line a paid prompt shows when it may not sell. Shape plus word, never
 * colour: the slashed circle is "unavailable" (paused), the dashed ring is
 * "cannot tell" (the status read failed). The glyph is decorative; the
 * sentence carries the meaning for a screen reader. Renders only inside a
 * `<SalesGate closed={…}>`, which tells it which of the two states it is.
 */
export function SalesClosedNote({ className = "" }: { className?: string }) {
  const gate = useContext(ClosedGateContext);
  if (!gate) return null;
  const paused = gate.state === "paused";
  return (
    <p
      role="status"
      data-sales-gate={gate.state}
      className={`flex items-start gap-2 text-sm leading-relaxed text-foreground ${className}`}
    >
      <span aria-hidden="true" className="shrink-0 font-mono text-muted">{paused ? SALES_GLYPH.paused : SALES_GLYPH.unknown}</span>
      <span>{paused ? SALES_PAUSED_LINE : SALES_UNKNOWN_LINE}</span>
    </p>
  );
}

interface SalesGateProps {
  /** The paid prompt: a price, an upgrade button, "See pricing". Shown only while sales are open. */
  children: ReactNode;
  /**
   * What to show instead while paused or when the status cannot be read.
   * Defaults to `<SalesClosedNote />`; pass `null` to show nothing. A
   * `<SalesClosedNote />` anywhere inside it says which state applies.
   */
  closed?: ReactNode;
  /** Shown while the status is loading. Defaults to nothing, so no price ever flashes. */
  loading?: ReactNode;
}

/**
 * The single gate every paid prompt on the site goes through
 * (docs/onboarding-audit/05-synthesis.md, PR 5). Fail-closed like the server
 * switch in lib/sales-pause.js: children render only when GET
 * /api/sales-status said `paused: false`. Usable from server components:
 * every prop is a rendered node, never a function.
 */
export function SalesGate({ children, closed, loading = null }: SalesGateProps) {
  const gate = useSalesGate();
  if (gate.state === "open") return <>{children}</>;
  if (gate.state === "loading") return <>{loading}</>;
  return (
    <ClosedGateContext.Provider value={gate}>
      {closed === undefined ? <SalesClosedNote /> : closed}
    </ClosedGateContext.Provider>
  );
}
