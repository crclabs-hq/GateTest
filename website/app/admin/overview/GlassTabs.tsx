"use client";

/**
 * GlassTabs: the in-page section tabs of the legacy /admin panel, as glass
 * pills with the current one lit (DESIGN.md section 8). A WAI-ARIA tablist:
 * Left / Right move between tabs and wrap, Home and End jump to the ends,
 * only the selected tab is in the tab order, and the panel names its tab
 * (aria-labelledby).
 *
 * aria-controls is set on the SELECTED tab only. Only the selected panel is
 * rendered (each tab fetches its own data when it opens, so rendering every
 * panel would make every tab fetch at load), and aria-controls must name an
 * element that exists; an inactive tab has no panel in the DOM to name.
 *
 * The strip scrolls sideways inside itself when the tabs do not fit, with an
 * edge fade on each side that has more tabs, and a tab chosen by keyboard is
 * scrolled into view. It never wraps and never makes the page scroll.
 *
 * A tab that reports a problem carries a badge. Colour is never the signal:
 * the badge has a count or a dot, and a visually hidden sentence says what
 * is wrong. Amber is the badge only, because it marks a finding.
 *
 * Replaces AdminTabs in ../ui.tsx for the Overview page; that component has
 * no other user and goes with the legacy tab strip (admin PR #4).
 */

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { TabDef } from "../ui";

export const tabDomId = (id: string) => `gt-tab-${id}`;
export const panelDomId = (id: string) => `gt-tabpanel-${id}`;

/** The index a key moves to, or null when the key is not a tablist key. Pure. */
export function nextTabIndex(key: string, current: number, count: number): number | null {
  if (count < 1) return null;
  if (key === "ArrowRight") return (current + 1) % count;
  if (key === "ArrowLeft") return (current - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

function Badge({ tab }: { tab: TabDef }) {
  if (!tab.status) return null;
  const word = tab.status === "error" ? "error" : "warning";
  const hasCount = typeof tab.count === "number";
  return (
    <span
      className="gt-tab-badge"
      data-finding=""
      data-severity={tab.status === "error" ? "error" : "warn"}
      data-bare={hasCount ? undefined : "true"}
      title={tab.statusLabel || word}
    >
      {hasCount ? (
        <>
          <span aria-hidden>{(tab.count as number) > 99 ? "99+" : tab.count}</span>
          <span className="gt-sr-only">{` — ${tab.count} ${word}${tab.count === 1 ? "" : "s"}${tab.statusLabel ? `: ${tab.statusLabel}` : ""}`}</span>
        </>
      ) : (
        <span className="gt-sr-only">{` — ${word}${tab.statusLabel ? `: ${tab.statusLabel}` : ""}`}</span>
      )}
    </span>
  );
}

export function GlassTabs({ tabs, active, onChange }: { tabs: TabDef[]; active: string; onChange: (id: string) => void }) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const strip = useRef<HTMLDivElement | null>(null);
  const [more, setMore] = useState({ left: false, right: false });

  // Which side has tabs out of sight: drives the edge fades.
  const measure = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setMore((m) => (m.left === left && m.right === right ? m : { left, right }));
  }, []);

  useEffect(() => {
    measure();
    const el = strip.current;
    if (!el) return;
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure, tabs.length]);

  // The chosen tab stays in view, by keyboard or click. A badge arriving later (or the web font)
  // widens the strip, so the scroll is repeated when the strip's shape changes, never on a
  // plain re-render (that would fight a reader who scrolled the strip by hand).
  const shape = tabs.map((t) => `${t.id}:${t.count ?? ""}:${t.status ?? ""}`).join("|");
  useEffect(() => {
    const show = () => {
      refs.current[active]?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
      // "Nearest" stops at the tab's edge and leaves the strip's own padding hidden: the ends go all the way.
      const el = strip.current;
      if (el && tabs.length > 0) {
        if (active === tabs[tabs.length - 1].id) el.scrollLeft = el.scrollWidth;
        else if (active === tabs[0].id) el.scrollLeft = 0;
      }
      measure();
    };
    show();
    let live = true;
    document.fonts?.ready.then(() => live && show());
    return () => {
      live = false;
    };
  }, [active, shape, measure]);

  function onKeyDown(e: KeyboardEvent) {
    const to = nextTabIndex(e.key, tabs.findIndex((t) => t.id === active), tabs.length);
    if (to === null) return;
    e.preventDefault();
    onChange(tabs[to].id);
    refs.current[tabs[to].id]?.focus();
  }
  return (
    <div className="gt-tabs-wrap" data-more-left={more.left || undefined} data-more-right={more.right || undefined}>
      <div ref={strip} role="tablist" aria-label="Admin sections" className="gt-tabs" onKeyDown={onKeyDown} onScroll={measure}>
        {tabs.map((t) => {
          const selected = active === t.id;
          return (
            <button
              key={t.id}
              ref={(el) => {
                refs.current[t.id] = el;
              }}
              id={tabDomId(t.id)}
              type="button"
              role="tab"
              className="gt-tab"
              aria-selected={selected}
              aria-controls={selected ? panelDomId(t.id) : undefined}
              tabIndex={selected ? 0 : -1}
              data-strong={t.danger ? "true" : undefined}
              onClick={() => onChange(t.id)}
            >
              {t.label}
              <Badge tab={t} />
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** The panel of the active tab: labelled by its tab, focusable so a keyboard user can scroll it. */
export function GlassTabPanel({ id, children }: { id: string; children: ReactNode }) {
  return (
    <div role="tabpanel" className="gt-tabpanel" id={panelDomId(id)} aria-labelledby={tabDomId(id)} tabIndex={-1}>
      {children}
    </div>
  );
}
