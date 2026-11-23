"use client";

import { useState, type ReactNode } from "react";

/** The free way to see every issue: the same engine on the visitor's own machine. */
export function freeCliCommand(targetUrl: string): string {
  return `npx -p @gatetest/cli gatetest --crawl ${targetUrl} --suite web`;
}

/**
 * The end of the free preview while nothing can be bought. A dead end ("N more
 * issues not shown" beside "Paid scans are paused") is replaced by what the
 * visitor can do now: run the checks free with the CLI, exact command given.
 * `children` carries the paused / cannot-tell line from the one sales source.
 */
export function FreePreviewEnds({ remaining, targetUrl, children }: { remaining: number; targetUrl: string; suite?: string; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const command = freeCliCommand(targetUrl);
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2400);
    } catch {
      /* error-ok — clipboard denied; the command is on screen to select */
    }
  }
  return (
    <section aria-label="Free preview ends here" className="rounded-2xl border border-border bg-[var(--surface-solid)] p-6 sm:p-8">
      <h3 className="text-xl font-semibold text-foreground mb-3">
        {remaining} more issue{remaining === 1 ? "" : "s"} not shown in the free preview
      </h3>
      <div className="text-sm leading-relaxed text-foreground">{children}</div>
      <p className="mt-4 text-sm text-foreground-secondary">To see every issue now, run the same checks free on your own machine:</p>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <code className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs text-foreground [overflow-wrap:anywhere]">{command}</code>
        <button type="button" onClick={copy} className="shrink-0 text-sm font-medium text-accent hover:text-accent-hover focus:outline-none focus-visible:underline">
          {copied ? "Copied!" : "Copy command"}
        </button>
      </div>
    </section>
  );
}
