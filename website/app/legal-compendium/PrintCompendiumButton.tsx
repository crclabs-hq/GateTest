"use client";

export default function PrintCompendiumButton() {
  return (
    <button
      type="button"
      onClick={() => window.print()}
      className="print:hidden inline-flex items-center justify-center rounded-full border border-border bg-[var(--surface-solid)] px-4 py-2 text-sm font-medium text-foreground hover:bg-surface-light transition-colors"
    >
      Print / Save PDF for Legal Review
    </button>
  );
}
