"use client";

import CommandBlock from "@/app/components/site/CommandBlock";
import { StateGlyph, type GlyphState } from "@/app/components/StateGlyph";
import { CLI_QUICK_COMMAND } from "@/app/lib/distribution";

/**
 * A free-scan error (docs/onboarding-audit/05-synthesis.md §3 Errors, §7
 * PR 3): one sentence and its code under `role="alert"`, then one next step.
 * The sentence comes from lib/scan-error.js by code, so no server string and
 * no raw JSON is ever rendered here.
 *
 * The next step is the local command with its Copy button (the door that
 * works whatever went wrong on our side, or for a private repository), plus
 * "Try again" when trying again can help. A bad URL's next step is the input
 * itself, which this alert describes (`id`).
 */

export interface ScanErrorViewModel {
  code: string;
  sentence: string;
  glyph: GlyphState;
  retry: boolean;
  local: boolean;
}

export function ScanErrorPanel({
  id,
  view,
  onRetry,
}: {
  id: string;
  view: ScanErrorViewModel;
  onRetry?: () => void;
}) {
  return (
    <div className="rounded-xl border border-[var(--v2-line-strong)] bg-[var(--v2-bg)] p-4 space-y-3" data-scan-error={view.code}>
      <div id={id} role="alert" className="space-y-1">
        <p className="text-sm text-foreground">
          <StateGlyph state={view.glyph} label={view.sentence} className="items-start" />
        </p>
        <p className="font-mono text-xs text-muted">code: {view.code}</p>
      </div>
      {(view.local || (view.retry && onRetry)) && (
        <div className="space-y-2">
          {view.local && (
            <>
              <p className="text-xs text-foreground-secondary">Run it on your machine instead:</p>
              <CommandBlock command={CLI_QUICK_COMMAND} label="local scan command" />
              <p className="text-xs text-muted">
                Your code stays on your machine. Anonymous module counts are sent unless{" "}
                <code className="font-mono text-foreground">GATETEST_NO_TELEMETRY=1</code>.
              </p>
            </>
          )}
          {view.retry && onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="btn-secondary min-h-9 px-4 py-2 rounded-xl text-sm font-semibold"
            >
              Try again
            </button>
          )}
        </div>
      )}
    </div>
  );
}
