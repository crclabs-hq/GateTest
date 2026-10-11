"use client";

/**
 * CopyId and CopyButton — one copy control for the owner console.
 *
 *   <CopyId value="4f1e9c2e0b7a…" />   mono id, middle-truncated, full value
 *                                       in `title`, a "Copy" button beside it
 *   <CopyButton text={markdown} />      a button that copies arbitrary text
 *
 * Both report what happened: "Copied" only when the clipboard took it,
 * "Copy failed" (with the browser's reason in `title`) when it did not —
 * the six copy buttons this replaces said "Copied" either way. The result is
 * announced through a polite live region.
 */

import { useEffect, useRef, useState } from "react";
import { copyText } from "../../lib/clipboard";
import { truncateMiddle } from "../../lib/truncate-middle";

type CopyState = { kind: "idle" } | { kind: "copied" } | { kind: "failed"; reason: string };

const RESET_MS = 1800;

function useCopy(text: string) {
  const [state, setState] = useState<CopyState>({ kind: "idle" });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  async function copy() {
    const outcome = await copyText(text);
    setState(outcome.ok ? { kind: "copied" } : { kind: "failed", reason: outcome.reason });
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState({ kind: "idle" }), RESET_MS);
  }
  return { state, copy };
}

export interface CopyButtonProps {
  text: string;
  /** Visible label when idle. */
  label?: string;
  /** Accessible name, e.g. "Copy commit SHA". Defaults to the label. */
  ariaLabel?: string;
  className?: string;
}

export function CopyButton({ text, label = "Copy", ariaLabel, className }: CopyButtonProps) {
  const { state, copy } = useCopy(text);
  const word = state.kind === "copied" ? "Copied" : state.kind === "failed" ? "Copy failed" : label;
  return (
    <>
      <button
        type="button"
        className={`gt-copy-btn${className ? ` ${className}` : ""}`}
        data-copy-state={state.kind}
        onClick={copy}
        aria-label={ariaLabel ?? label}
        title={state.kind === "failed" ? `Copy failed — ${state.reason}` : undefined}
      >
        {word}
      </button>
      <span className="gt-sr-only" role="status" aria-live="polite">
        {state.kind === "copied" ? "Copied to the clipboard" : state.kind === "failed" ? `Copy failed — ${state.reason}` : ""}
      </span>
    </>
  );
}

export interface CopyIdProps {
  value: string;
  /** Visible characters including the ellipsis. */
  max?: number;
  /** What the id is, for the copy button's accessible name ("commit SHA"). */
  noun?: string;
  className?: string;
}

export function CopyId({ value, max = 14, noun = "id", className }: CopyIdProps) {
  return (
    <span className={`gt-copy-id${className ? ` ${className}` : ""}`}>
      <span className="gt-id" title={value}>
        {truncateMiddle(value, max)}
      </span>
      <CopyButton text={value} ariaLabel={`Copy ${noun} ${value}`} />
    </span>
  );
}
