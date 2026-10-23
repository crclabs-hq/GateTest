"use client";

/**
 * NextActions — the ranked list of what to do next
 * (docs/admin-audit/05-synthesis.md §3). The list is built on the server
 * from the same panel reads the page shows (lib/admin-next-actions.ts); this
 * draws it, shows the first six, and binds keys 1–8 to the visible actions.
 *
 * An action is a real link, or "Retry" — the page's own read again. Never a
 * button that does nothing. An empty list is said in words, and only after
 * a read that worked (the caller renders this only for an ok read).
 */

import { useEffect, useRef, useState } from "react";
import type { NextAction } from "../../lib/admin-overview-model";
import { Mark } from "./Mark";

const SHOWN = 6;
const KEYED = 8;

function isTyping(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName);
}

export function NextActions({ actions, onRetry }: { actions: NextAction[]; onRetry?: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);
  const visible = expanded ? actions : actions.slice(0, SHOWN);
  const hidden = actions.length - visible.length;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || isTyping(e.target)) return;
      if (document.querySelector("[role=dialog][aria-modal=true]")) return;
      const n = Number(e.key);
      if (!Number.isInteger(n) || n < 1 || n > KEYED) return;
      const control = listRef.current?.querySelector<HTMLElement>(`[data-action-control][aria-keyshortcuts="${n}"]`);
      if (!control) return;
      e.preventDefault();
      control.click();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  if (actions.length === 0) {
    return <p className="gt-nx-none">Nothing to do: every panel read, and none of them asks for an action.</p>;
  }

  return (
    <>
      <ol className="gt-nx" ref={listRef} id="gt-nx-list">
        {visible.map((a, i) => (
          <li key={a.key} data-action={a.key} data-mark={a.mark} data-gate-path={a.gatePath || undefined}>
            <Mark kind={a.mark} />
            <div className="gt-nx-text">
              <div className="gt-nx-t">{a.title}</div>
              <div className="gt-nx-d">{a.detail}</div>
            </div>
            {a.href ? (
              <a className="gt-admin-btn gt-nx-go" href={a.href} data-action-control aria-keyshortcuts={i < KEYED ? String(i + 1) : undefined}>
                {a.verb}
                {i < KEYED ? <kbd aria-hidden="true">{i + 1}</kbd> : null}
              </a>
            ) : onRetry ? (
              <button type="button" className="gt-admin-btn gt-nx-go" onClick={onRetry} data-action-control aria-keyshortcuts={i < KEYED ? String(i + 1) : undefined}>
                {a.verb}
                {i < KEYED ? <kbd aria-hidden="true">{i + 1}</kbd> : null}
              </button>
            ) : null}
          </li>
        ))}
      </ol>
      {actions.length > SHOWN ? (
        <div className="gt-nx-more">
          <button type="button" className="gt-copy-btn" aria-expanded={expanded} aria-controls="gt-nx-list" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "Show fewer" : `Show ${hidden} more`}
          </button>
        </div>
      ) : null}
    </>
  );
}
