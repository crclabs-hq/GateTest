"use client";

/**
 * The one control that copies the result's share link. A 44 px target on
 * touch screens (the page's other controls match), and the copy is announced
 * politely so a screen-reader user hears that it worked.
 */
export function ShareLinkButton({ copied, onCopy }: { copied: boolean; onCopy: () => void }) {
  return (
    <button
      type="button"
      onClick={onCopy}
      className="inline-flex min-h-11 items-center gap-2 rounded-lg px-3 text-xs font-mono text-muted hover:text-foreground transition-colors"
    >
      <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" focusable="false">
        <circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" />
        <path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4" />
      </svg>
      {copied ? "Link copied" : "Copy share link"}
      <span className="sr-only" role="status" aria-live="polite">{copied ? "Share link copied to the clipboard." : ""}</span>
    </button>
  );
}
