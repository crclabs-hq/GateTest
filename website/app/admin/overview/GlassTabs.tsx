"use client";

/**
 * GlassTabs: the in-page section tabs of the legacy /admin panel, as glass
 * pills with the current one lit (DESIGN.md section 8). A WAI-ARIA tablist:
 * Left / Right move between tabs and wrap, Home and End jump to the ends,
 * only the selected tab is in the tab order, every tab names the panel it
 * controls (aria-controls) and the panel names its tab (aria-labelledby).
 *
 * A tab that reports a problem carries a badge. Colour is never the signal:
 * the badge has a count or a dot, and a visually hidden sentence says what
 * is wrong. Amber is the badge only, because it marks a finding.
 *
 * Replaces AdminTabs in ../ui.tsx for the Overview page; that component has
 * no other user and goes with the legacy tab strip (admin PR #4).
 */

import { useRef, type KeyboardEvent, type ReactNode } from "react";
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
  function onKeyDown(e: KeyboardEvent) {
    const to = nextTabIndex(e.key, tabs.findIndex((t) => t.id === active), tabs.length);
    if (to === null) return;
    e.preventDefault();
    onChange(tabs[to].id);
    refs.current[tabs[to].id]?.focus();
  }
  return (
    <div role="tablist" aria-label="Admin sections" className="gt-tabs" onKeyDown={onKeyDown}>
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
            aria-controls={panelDomId(t.id)}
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
