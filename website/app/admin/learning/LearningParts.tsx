"use client";

/**
 * Small parts of /admin/learning: one figure from one read (in that read's
 * own state), the score and dissent-sum formatters, and the star tile.
 */

import type { ReactNode } from "react";
import { Stat, type ReadView } from "../_ui";
import type { LearningData } from "./types";

/** One figure from one read, in that read's own state. */
export function figure<T>(view: ReadView<T>, label: string, show: (data: T) => { value: ReactNode; detail?: ReactNode }) {
  const cur = view.current;
  if (!cur) return <Stat label={label} value="Reading…" detail="waiting for the read" />;
  if (cur.state === "failed") return <Stat label={label} state="failed" detail={cur.message} />;
  if (cur.state === "cannot-tell") return <Stat label={label} state="cannot-tell" detail={cur.reason} />;
  const { value, detail } = show(cur.data);
  return <Stat label={label} value={value} detail={detail} />;
}

export const score = (n: number | null) => (n == null ? "None yet" : n.toFixed(2));
export const sumKinds = (d: LearningData) => (d.kindsBreakdown ?? []).reduce((s, k) => s + (k.n || 0), 0);

export function StarTile() {
  return (
    <span className="gt-learn-tile" aria-hidden="true">
      <svg viewBox="0 0 24 24" focusable="false">
        <path d="M12 1.5 14.7 9.3 22.5 12 14.7 14.7 12 22.5 9.3 14.7 1.5 12 9.3 9.3z" fill="currentColor" />
      </svg>
    </span>
  );
}
