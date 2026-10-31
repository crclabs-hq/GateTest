"use client";

/**
 * <FindingDismiss> — "Not a real issue" on a finding row. POSTs to
 * /api/finding/dismiss with the rule id, the scan's access capability (the
 * checkout session id this page is addressed by; the server attributes the
 * dismissal to the scan's owner only when it matches) and an optional short
 * note. The row never carries the finding text or code.
 *
 * Optimistic: the row reads "Dismissed" at once; a failed request puts the
 * button back with an error and a retry. Stages: idle, editing, pending,
 * done, failed.
 */

import { useState } from "react";

interface Props {
  /** The finding's module id: the .gatetestignore identity of the rule. */
  rule: string;
  file?: string | null;
  line?: number | null;
  /** The scan capability (checkout session id); without it the dismissal stays anonymous. */
  scanId?: string | null;
  className?: string;
}

type Stage = "idle" | "editing" | "pending" | "done" | "failed";

const NOTE_MAX = 200;

export function FindingDismiss({ rule, file, line, scanId, className = "" }: Props) {
  const [stage, setStage] = useState<Stage>("idle");
  const [note, setNote] = useState("");

  async function send() {
    setStage("pending");
    try {
      const res = await fetch("/api/finding/dismiss", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rule,
          reason: "false-positive",
          scanId: scanId || undefined,
          file: file || undefined,
          line: typeof line === "number" ? line : undefined,
          comment: note.trim() || undefined,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setStage("done");
    } catch {
      setStage("failed");
    }
  }

  function stop(e: React.SyntheticEvent) {
    // Rows live inside clickable containers; a click here must not toggle them.
    e.preventDefault();
    e.stopPropagation();
  }

  if (stage === "done" || stage === "pending") {
    return (
      <span className={`text-[11px] text-muted whitespace-nowrap ${className}`} role="status" aria-live="polite">
        Dismissed
      </span>
    );
  }

  const buttonClass =
    "text-[11px] font-medium text-muted hover:text-accent underline-offset-2 hover:underline whitespace-nowrap focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 rounded";

  if (stage === "editing" || stage === "failed") {
    return (
      <span className={`inline-flex items-center gap-1.5 ${className}`} onClick={stop}>
        <input
          type="text"
          value={note}
          maxLength={NOTE_MAX}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") { stop(e); void send(); }
            if (e.key === "Escape") { stop(e); setStage("idle"); }
          }}
          placeholder="Note (optional)"
          aria-label={`Optional note for dismissing the ${rule} finding`}
          className="w-36 rounded border border-border bg-surface-solid px-1.5 py-0.5 text-[11px] text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
        />
        <button type="button" onClick={(e) => { stop(e); void send(); }} className={buttonClass} aria-label={`Confirm: ${rule} finding is not a real issue`}>
          {stage === "failed" ? "Retry" : "Dismiss"}
        </button>
        <button type="button" onClick={(e) => { stop(e); setStage("idle"); }} className={buttonClass}>
          Cancel
        </button>
        {stage === "failed" && (
          <span className="text-[11px] text-red-700 whitespace-nowrap" role="alert">Could not dismiss.</span>
        )}
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={(e) => { stop(e); setStage("editing"); }}
      aria-label={`Mark the ${rule} finding as not a real issue`}
      className={`${buttonClass} ${className}`}
    >
      Not a real issue
    </button>
  );
}
