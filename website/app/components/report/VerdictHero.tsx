import type { ReactNode } from "react";
import { markShape, type VerdictKind } from "./report-logic";
import "./report.css";
import "./report-rows.css";

/** One figure in the tally. `value: null` is a source that was not read: the words, never a zero. */
export interface TallyItem {
  label: string;
  value: string | number | null;
  /** A found figure is amber; nothing else is. */
  found?: boolean;
}

const GLYPH: Record<"found" | "passed", string> = {
  found: "M6 6l12 12M18 6L6 18",
  passed: "M6 12.5l4 4 8-9",
};

function VerdictMark({ kind }: { kind: VerdictKind }) {
  const shape = markShape(kind);
  const path = shape === "found" || shape === "passed" ? GLYPH[shape] : null;
  return (
    <div className="rp-vb" data-mark={shape} data-found={shape === "found" ? "" : undefined} aria-hidden="true">
      {path && (
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
          <path d={path} />
        </svg>
      )}
    </div>
  );
}

/**
 * The verdict hero of the glossy report (DESIGN.md sections 3, 4, 7; the
 * approved report draft): crumb, the mark and the headline, one sentence,
 * fact chips, the tally on one ruled row, and the names of the checks that
 * found something. Every part is optional: a state that has no number to
 * show (a scan still running, a link that names no scan) passes none, and
 * nothing is invented to fill the space.
 */
export function VerdictHero({
  kind,
  title,
  sub,
  crumb,
  lock,
  facts,
  tally,
  foundIn,
  foundInLabel,
  as: Title = "h1",
  children,
}: {
  kind: VerdictKind;
  title: string;
  sub?: ReactNode;
  crumb?: ReactNode;
  lock?: ReactNode;
  facts?: readonly string[];
  tally?: readonly TallyItem[];
  foundIn?: readonly string[];
  foundInLabel?: string;
  /** The headline element: "h2" where the page already owns an h1 (the playground result). */
  as?: "h1" | "h2";
  children?: ReactNode;
}) {
  return (
    <header className="rp-hero" data-verdict={kind}>
      {crumb && <div className="rp-crumb">{crumb}</div>}
      <div className="rp-verdict">
        <VerdictMark kind={kind} />
        <Title className="rp-title">{title}</Title>
      </div>
      {sub && <p className="rp-sub">{sub}</p>}
      {lock && <p className="rp-lock">{lock}</p>}
      {facts && facts.length > 0 && (
        <ul className="rp-facts" aria-label="Scan facts">
          {facts.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      )}
      {tally && tally.length > 0 && (
        <dl className="rp-tally" data-tally>
          {tally.map((t) => (
            <div key={t.label} className={t.value === null ? "unread" : t.found ? "hot" : undefined} data-found={t.found && t.value !== null ? "" : undefined}>
              <dt>{t.label}</dt>
              <dd>
                {t.value === null ? (
                  <>
                    <span className="rp-ring" aria-hidden="true" />
                    Not read
                  </>
                ) : (
                  t.value
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {foundIn && foundIn.length > 0 && (
        <>
          <p className="rp-cells-n">{foundInLabel ?? `The ${foundIn.length} checks that found problems`}</p>
          <ul className="rp-cells" data-found="" aria-label={foundInLabel ?? "Checks that found problems"}>
            {foundIn.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </>
      )}
      {children}
    </header>
  );
}

/** A notice that something was not checked (a ring first, then plain words), or a finding notice in amber. */
export function ReportNote({
  tone,
  role = "status",
  children,
  ...rest
}: {
  tone?: "found";
  role?: "status" | "alert";
  children: ReactNode;
} & Record<`data-${string}`, string | boolean | undefined>) {
  return (
    <div className="rp-note" role={role} data-tone={tone} data-found={tone === "found" ? "" : undefined} {...rest}>
      <span className="rp-ring" aria-hidden="true" />
      <div>{children}</div>
    </div>
  );
}
