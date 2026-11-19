"use client";

import { useEffect, useState } from "react";
import { copyToClipboard } from "../CopyButton";

/** The terminal's Copy button: a word says what happened, never colour alone. */
export function HomeCopy({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "blocked">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 1600);
    return () => clearTimeout(t);
  }, [state]);

  async function copy() {
    setState((await copyToClipboard(text)) ? "copied" : "blocked");
  }

  const said = state === "copied" ? "Copied" : state === "blocked" ? "Copy blocked. Select the commands instead." : "";
  return (
    <>
      <button type="button" className="hm-copy" onClick={copy} aria-label={`Copy ${label}`}>
        {state === "copied" ? "Copied" : state === "blocked" ? "Blocked" : "Copy"}
      </button>
      <span className="sr-only" role="status">{said}</span>
    </>
  );
}
