"use client";

/**
 * <ChatWidget /> — the support agent on every page (app/layout.tsx).
 *
 * A launcher button that opens a panel around <SupportConversation />, the
 * one conversation component /support and the dashboard panel also render
 * (components/support/). Not shown on /support itself, where the page is the
 * conversation.
 *
 * The panel is a non-modal dialog: Escape closes it and returns focus to the
 * launcher; opening it focuses the question field.
 */

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { SupportConversation } from "./support/SupportConversation";
import { watchSupportOwner } from "./support/ownerWatch";
import { chatHiddenOn } from "./chat-hidden";
import { useLauncherAvoidance } from "./useLauncherAvoidance";
import "./chat-launcher.css";


export function ChatWidget() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const launcherRef = useRef<HTMLButtonElement | null>(null);
  const returnFocus = useRef(false);
  // On a phone the closed launcher steps aside (never reflows the page) while it
  // would cover a control or a text field has focus.
  const away = useLauncherAvoidance(launcherRef, !open, pathname);

  // Every page, /support included (before the early return below): other
  // tabs' /api/auth/me reads can clear this tab's account copy.
  useEffect(() => watchSupportOwner(), []);

  // The launcher is re-mounted when the panel closes, so focus moves to it
  // after that render, not in the handler that closed the panel.
  useEffect(() => {
    if (!open && returnFocus.current) {
      returnFocus.current = false;
      launcherRef.current?.focus();
    }
  }, [open]);

  const close = () => { returnFocus.current = true; setOpen(false); };

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (chatHiddenOn(pathname)) return null;

  return (
    <>
      {/* The launcher is fixed over the page corner. On a phone it would sit on the last
          control of every page, so the page gets room beneath its content for as long
          as the launcher is drawn (the panel, when open, covers the screen anyway). */}
      {!open && <style>{`@media (max-width: 639px) { body { padding-bottom: 5.5rem; } }`}</style>}
      {!open && (
        <button
          ref={launcherRef}
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Open support chat"
          aria-expanded={false}
          data-chat-widget
          inert={away}
          aria-hidden={away || undefined}
          className={`fixed right-3 bottom-[calc(0.75rem+env(safe-area-inset-bottom))] z-50 chat-launcher inline-flex items-center justify-center w-11 h-11 rounded-full transition-[opacity,transform,box-shadow,border-color] duration-200 focus:outline-none sm:bottom-6 sm:right-6 sm:w-14 sm:h-14 ${away ? "pointer-events-none translate-y-6 opacity-0 motion-reduce:translate-y-0" : ""}`}
        >
          <svg className="w-5 h-5 sm:w-6 sm:h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
          </svg>
          <span className="chat-launcher-label" aria-hidden>Ask us</span>
        </button>
      )}

      {open && (
        <div
          className="fixed inset-0 sm:inset-auto sm:bottom-6 sm:right-6 z-50 sm:w-100 sm:max-w-[calc(100vw-2rem)] sm:h-150 sm:max-h-[calc(100vh-3rem)] bg-background border border-border sm:rounded-2xl shadow-2xl flex flex-col"
          role="dialog"
          aria-label="GateTest support chat"
        >
          <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-background-alt sm:rounded-t-2xl">
            <div>
              <p className="font-semibold text-foreground leading-tight">GateTest Support</p>
              <p className="text-xs text-muted">AI assistant · <a className="underline" href="/support">open the support page</a></p>
            </div>
            <button
              type="button"
              onClick={close}
              aria-label="Close support chat"
              className="p-2 rounded-lg text-muted hover:text-foreground transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/30"
            >
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
          <div className="flex-1 min-h-0">
            <SupportConversation variant="widget" autoFocus />
          </div>
        </div>
      )}
    </>
  );
}
