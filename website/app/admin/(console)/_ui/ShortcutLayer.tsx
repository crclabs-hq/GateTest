"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { CommandPalette } from "./CommandPalette";
import { Kbd } from "./Kbd";
import { ModalDialog } from "./ModalDialog";
import { GO_SEQUENCES, createSequenceParser, isTypingContext } from "./lib/shortcuts";

/** Owns the global keys: Cmd/Ctrl+K, `g` sequences and `?`. Renders the palette and the help overlay. */
export function ShortcutLayer() {
  const router = useRouter();
  const parser = useMemo(() => createSequenceParser(), []);
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
        return;
      }
      if (e.defaultPrevented || isTypingContext(e.target as HTMLElement | null, e)) return;
      if (document.querySelector("dialog[open]")) return;
      const hit = parser.feed(e.key, Date.now());
      if (hit?.type === "go") router.push(hit.target.href);
      else if (hit?.type === "help") setHelp(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [parser, router]);

  return (
    <>
      <button type="button" className="mc-link-btn" onClick={() => setPalette(true)} aria-label="Open command palette">
        Search <Kbd>Ctrl/Cmd K</Kbd>
      </button>
      <CommandPalette open={palette} onClose={() => setPalette(false)} />
      <ModalDialog open={help} onClose={() => setHelp(false)} labelledBy="mc-help-title">
        <h2 id="mc-help-title">Keyboard shortcuts</h2>
        <div className="mc-help">
          <span><Kbd>Ctrl/Cmd K</Kbd></span><span>Command palette</span>
          {Object.entries(GO_SEQUENCES).map(([key, t]) =>
            t.stage ? (
              <Row key={key} keys="" text={`${t.label}: ${t.stage}, no shortcut yet`} />
            ) : (
              <Row key={key} keys={`g ${key}`} text={`Go to ${t.label}`} />
            ),
          )}
          <span><Kbd>?</Kbd></span><span>This help</span>
        </div>
        <div className="mc-actions">
          <button type="button" className="mc-btn" onClick={() => setHelp(false)}>Close</button>
        </div>
      </ModalDialog>
    </>
  );
}

function Row({ keys, text }: { keys: string; text: string }) {
  return (
    <>
      <span>{keys ? <Kbd>{keys}</Kbd> : null}</span>
      <span>{text}</span>
    </>
  );
}
