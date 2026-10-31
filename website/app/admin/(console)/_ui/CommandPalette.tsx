"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ACTIONS_NOTE, NAV_COMMANDS, type Command } from "./commands";
import { rank } from "./lib/fuzzy";
import { Kbd } from "./Kbd";
import { ModalDialog } from "./ModalDialog";

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);

  const results = useMemo(() => rank(query, NAV_COMMANDS, (c) => [c.label]).map((r) => r.item), [query]);
  const index = Math.min(active, Math.max(0, results.length - 1));

  const run = (c: Command | undefined) => {
    if (!c || c.stage) return;
    onClose();
    setQuery("");
    router.push(c.href);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive(index + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(Math.max(0, index - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      run(results[index]);
    }
  };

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
            aria-disabled={c.stage ? true : undefined}
            onClick={() => run(c)}
          >
            <span>{c.label}</span>
            <span>{c.stage ?? (c.hint ? <Kbd>{c.hint}</Kbd> : null)}</span>
          </li>
        ))}
        {results.length === 0 ? <li role="option" aria-selected="false" aria-disabled="true">No match</li> : null}
      </ul>
      <p className="mc-note" role="status">{ACTIONS_NOTE}</p>
    </ModalDialog>
  );
}
