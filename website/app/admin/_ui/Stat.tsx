/**
 * Stat and StatStrip — a labelled number, and a row of them
 * (docs/admin-audit/05-synthesis.md §2 "strip cells carry own state").
 *
 * A cell carries its OWN read state: an ok cell shows its value; a failed
 * cell is ruled (2 px ink edge) and says "Failed"; a cannot-tell cell is
 * hatched and says "Cannot tell". A failed or unknown cell never shows a
 * value — not a zero, not a dash that reads as zero. Replaces the admin's
 * two Stat copies and the stats-bar StatCard.
 *
 * Server-safe: no hooks.
 */

import type { ReactNode } from "react";
import { Mark } from "./Mark";

export type StatState = "ok" | "failed" | "cannot-tell";

export interface StatProps {
  label: ReactNode;
  /** Shown only when state is "ok". */
  value?: ReactNode;
  /** One short line under the value (or the reason, when not ok). */
  detail?: ReactNode;
  state?: StatState;
  /** Monospace value (ids, SHAs). Numbers are tabular in every case. */
  mono?: boolean;
  href?: string;
}

export function Stat({ label, value, detail, state = "ok", mono, href }: StatProps) {
  const body = (
    <>
      <span className="gt-stat-l">{label}</span>
      {state === "ok" ? (
        <span className={`gt-stat-v${mono ? " gt-mono" : ""}`}>{value}</span>
      ) : (
        <span className="gt-stat-v gt-stat-v-state">
          <Mark kind={state === "failed" ? "failed" : "notrun"} />
          {state === "failed" ? "Failed" : "Cannot tell"}
        </span>
      )}
      {detail ? <span className="gt-stat-d">{detail}</span> : null}
    </>
  );
  return href ? (
    <a className="gt-stat" data-state={state} href={href}>
      {body}
    </a>
  ) : (
    <div className="gt-stat" data-state={state}>
      {body}
    </div>
  );
}

/** A bordered row of Stat cells. `label` names the strip for assistive tech. */
export function StatStrip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="gt-stat-strip" role="group" aria-label={label}>
      {children}
    </div>
  );
}
