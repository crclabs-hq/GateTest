"use client";

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { nextTabIndex } from "./report-logic";
import "./report.css";
import "./report-rows.css";

export interface ReportTab {
  id: string;
  label: string;
  /** The count printed in the tab. `null` prints no count. */
  count: number | null;
  panel: ReactNode;
}

/**
 * The findings tablist of the report (the approved draft: Errors, Warnings,
 * Notes, All checks). A real WAI-ARIA tablist: roving tabindex, ArrowLeft and
 * ArrowRight (wrapping), Home and End, automatic activation, and every panel
 * is a tabpanel labelled by its tab. Panels that are not selected stay in
 * the DOM with `hidden`, so a tab's count and its panel never disagree.
 */
export function ReportTabs({
  tabs,
  label,
  initial = 0,
}: {
  tabs: readonly ReportTab[];
  label: string;
  /** The tab shown first (the first one that has something to show). */
  initial?: number;
}) {
  const base = useId();
  const [active, setActive] = useState(Math.min(Math.max(initial, 0), Math.max(tabs.length - 1, 0)));
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  function onKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    const next = nextTabIndex(e.key, index, tabs.length);
    if (next === null) return;
    e.preventDefault();
    setActive(next);
    refs.current[next]?.focus();
  }

  return (
    <div className="rp-tabset">
      <div className="rp-tabs" role="tablist" aria-label={label}>
        {tabs.map((t, i) => (
          <button
            key={t.id}
            ref={(el) => { refs.current[i] = el; }}
            type="button"
            role="tab"
            id={`${base}-tab-${t.id}`}
            aria-selected={i === active}
            aria-controls={`${base}-panel-${t.id}`}
            tabIndex={i === active ? 0 : -1}
            className="rp-tab"
            data-tab={t.id}
            onClick={() => setActive(i)}
            onKeyDown={(e) => onKeyDown(e, i)}
          >
            {t.label}
            {t.count !== null && <span className="rp-count">{t.count}</span>}
          </button>
        ))}
      </div>
      {tabs.map((t, i) => (
        <section
          key={t.id}
          role="tabpanel"
          id={`${base}-panel-${t.id}`}
          aria-labelledby={`${base}-tab-${t.id}`}
          tabIndex={0}
          hidden={i !== active}
          className="rp-pane"
          data-panel={t.id}
        >
          {t.panel}
        </section>
      ))}
    </div>
  );
}
