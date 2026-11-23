import type { ReactNode } from "react";
import { StateGlyph, type GlyphState } from "@/app/components/StateGlyph";
import "../report/report.css";
import "../report/report-rows.css";
import "./panel.css";

/**
 * The customer panel's shared parts (DESIGN.md sections 3, 4, 7, 8): every
 * signed-in page is built from these and defines none of its own, so a page
 * that moves from Scans to Usage to Account keeps one look and one set of
 * states. Server-safe: no hooks, no state.
 */

/** The page shell: ground glow, gutter, and a width (wide, narrow, form, or centred for a lone state). */
export function PanelShell({ width = "wide", children, as: Tag = "div", inLayout }: {
  width?: "wide" | "narrow" | "form" | "center";
  children: ReactNode;
  as?: "div" | "main";
  /** The surrounding layout already draws the ground glow (the dashboard layout does). */
  inLayout?: boolean;
}) {
  return (
    <Tag className={inLayout ? "cp" : "rp cp"}>
      <div className="cp-wrap" data-width={width === "wide" ? undefined : width}>{children}</div>
    </Tag>
  );
}

/** The page head: gradient title, one sub line, actions on the right. */
export function PanelHead({ title, sub, actions, size, as: Title = "h1" }: {
  title: string;
  sub?: ReactNode;
  actions?: ReactNode;
  size?: "md";
  as?: "h1" | "h2";
}) {
  return (
    <div className="cp-head">
      <div>
        <Title className="cp-title" data-size={size}>{title}</Title>
        {sub && <p className="cp-sub">{sub}</p>}
      </div>
      {actions && <div className="cp-acts">{actions}</div>}
    </div>
  );
}

export interface Figure {
  label: string;
  /** null is a source that was not read: the words "Not read", never a zero or a dash. */
  value: string | number | null;
  /** A found figure is amber; nothing else is. */
  found?: boolean;
  note?: string;
}

/** The one figure plate: one glass plate, one ruled row (DESIGN.md "Figures"). */
export function FigurePlate({ figures, label }: { figures: readonly Figure[]; label: string }) {
  return (
    <section className="glass-card rp-card cp-plate" aria-label={label} style={{ ["--cp-n" as string]: figures.length }}>
      <dl className="cp-figs">
        {figures.map((f) => (
          <div key={f.label} className={f.value === null ? "unread" : f.found ? "hot" : undefined}>
            <dt>{f.label}</dt>
            <dd>
              {f.value === null ? (<><span className="rp-ring" aria-hidden="true" />Not read</>) : f.value}
            </dd>
            {f.note && <dd className="note">{f.note}</dd>}
          </div>
        ))}
      </dl>
    </section>
  );
}

export type StateKind = "loading" | "empty" | "error" | "notChecked" | "unverified" | "signedOut" | "pending" | "failed";

const KIND_MARK: Record<StateKind, { glyph: GlyphState | null; word: string }> = {
  loading: { glyph: "running", word: "Loading" },
  pending: { glyph: "queued", word: "Pending" },
  empty: { glyph: null, word: "Nothing here yet" },
  error: { glyph: "failed", word: "Did not load" },
  failed: { glyph: "failed", word: "Failed" },
  notChecked: { glyph: "notChecked", word: "Not checked" },
  unverified: { glyph: "notChecked", word: "Not checked" },
  signedOut: { glyph: null, word: "Signed out" },
};

/**
 * A state card. Every state of a panel is one of these kinds, and each says
 * what happened in words beside its mark: loading and pending are polite
 * status regions, error and failed are alerts, not checked is a ring and
 * never reads as a pass.
 */
export function StateCard({ kind, title, children, actions, centered, as: Title = "h2", markWord }: {
  kind: StateKind;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
  centered?: boolean;
  as?: "h1" | "h2";
  markWord?: string;
}) {
  const mark = KIND_MARK[kind];
  const alert = kind === "error" || kind === "failed";
  return (
    <section
      className="glass-card rp-card cp-state"
      data-state={kind}
      data-centered={centered ? "" : undefined}
      role={alert ? "alert" : kind === "loading" || kind === "pending" ? "status" : undefined}
      aria-busy={kind === "loading" ? true : undefined}
    >
      <p className="cp-state-top">
        {mark.glyph ? <StateGlyph state={mark.glyph} label={markWord ?? mark.word} /> : <span>{markWord ?? mark.word}</span>}
      </p>
      <Title>{title}</Title>
      {children}
      {actions && <div className="cp-acts">{actions}</div>}
    </section>
  );
}

/** Placeholder rows while a list loads: bars the shape of the rows to come, no invented numbers. */
export function SkeletonRows({ rows = 3, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <section className="glass-card rp-card cp-card" role="status" aria-busy="true" aria-label={label} data-state="loading">
      <div className="cp-skel" aria-hidden="true">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i}>
            <span className="cp-bar" style={{ width: `${58 - i * 9}%` }} />
            <span className="cp-bar" style={{ width: `${34 + i * 6}%`, height: 9 }} />
          </div>
        ))}
      </div>
      <span className="sr-only">{label}</span>
    </section>
  );
}

/** An inline message: a ring first (not checked), or the amber square for a finding. */
export function PanelMessage({ tone, role = "status", children }: { tone?: "found"; role?: "status" | "alert"; children: ReactNode }) {
  return (
    <p className="cp-msg" role={role} data-tone={tone}>
      <span className="rp-ring" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}
