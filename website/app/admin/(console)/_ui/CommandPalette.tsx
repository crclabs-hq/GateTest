"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ACTIONS_URL, NAV_COMMANDS, parseActions, type ActionCommand, type Command } from "./commands";
import { rank } from "./lib/fuzzy";
import { Kbd } from "./Kbd";
import { ModalDialog } from "./ModalDialog";

type ActionsState = { kind: "loading" } | { kind: "ready"; actions: ActionCommand[] } | { kind: "unavailable"; why: string };

async function loadActions(): Promise<ActionsState> {
  try {
    const res = await fetch(ACTIONS_URL, { credentials: "same-origin" });
    if (!res.ok) return { kind: "unavailable", why: `actions metadata not available (${res.status})` };
    return { kind: "ready", actions: parseActions(await res.json()) };
  } catch {
    return { kind: "unavailable", why: "actions metadata did not answer" };
  }
}

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [actions, setActions] = useState<ActionsState>({ kind: "loading" });

  useEffect(() => {
    if (!open) return;
    let live = true;
    loadActions().then((s) => live && setActions(s));
    return () => {
      live = false;
    };
  }, [open]);

  const all: Command[] = useMemo(
    () => [...NAV_COMMANDS, ...(actions.kind === "ready" ? actions.actions : [])],
    [actions],
  );
  const results = useMemo(() => rank(query, all, (c) => [c.label]).map((r) => r.item), [query, all]);
  const index = Math.min(active, Math.max(0, results.length - 1));

  const run = (c: Command | undefined) => {
    if (!c) return;
    const href = c.href;
    if (!href) return;
    onClose();
    setQuery("");
    router.push(href);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") (e.preventDefault(), setActive(index + 1));
    else if (e.key === "ArrowUp") (e.preventDefault(), setActive(Math.max(0, index - 1)));
    else if (e.key === "Enter") (e.preventDefault(), run(results[index]));
  };

  const note =
    actions.kind === "unavailable" ? `Navigation only: ${actions.why}.` : actions.kind === "loading" ? "Loading actions..." : null;

  return (
    <ModalDialog open={open} onClose={onClose} labelledBy="mc-palette-title">
      <h2 id="mc-palette-title" className="mc-sr">Command palette</h2>
      <input
        className="mc-input"
        role="combobox"
        aria-expanded="true"
        aria-controls="mc-palette-list"
        aria-activedescendant={results[index] ? `mc-cmd-${results[index].id}` : undefined}
        aria-label="Type a command"
        placeholder="Type a command or page"
        autoFocus
        value={query}
        autoComplete="off"
        onChange={(e) => (setQuery(e.target.value), setActive(0))}
        onKeyDown={onKey}
      />
      <ul id="mc-palette-list" role="listbox" aria-label="Commands" className="mc-palette-list">
        {results.map((c, i) => (
          <li
            key={c.id}
            id={`mc-cmd-${c.id}`}
            role="option"
            aria-selected={i === index}
            aria-disabled={c.kind === "action" && !c.href ? true : undefined}
            onClick={() => run(c)}
          >
            <span>{c.label}</span>
            <span>
              {c.kind === "navigate" && c.hint ? <Kbd>{c.hint}</Kbd> : null}
              {c.kind === "action" ? `${c.role}${c.stepUp ? " + step-up" : ""}` : null}
            </span>
          </li>
        ))}
        {results.length === 0 ? <li role="option" aria-selected="false" aria-disabled="true">No match</li> : null}
      </ul>
      {note ? <p className="mc-note" role="status">{note}</p> : null}
    </ModalDialog>
  );
}
