"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { applyAdminTheme, readStoredAdminTheme, type AdminThemeChoice } from "./theme-script";

/**
 * The owner names the two themes White and Black (2026-09-30); "System"
 * follows the OS. Stored values stay light / dark — the pre-paint script and
 * localStorage contract in theme-script.ts are unchanged.
 */
export const THEME_OPTIONS: ReadonlyArray<{ id: AdminThemeChoice; label: string }> = [
  { id: "system", label: "System" },
  { id: "light", label: "White" },
  { id: "dark", label: "Black" },
];

/** Arrow-key target in a wrapping radiogroup (keyboard journey: e2e/admin-tokens.spec.ts). */
export function nextThemeIndex(current: number, key: string, count: number): number | null {
  if (key === "ArrowRight" || key === "ArrowDown") return (current + 1) % count;
  if (key === "ArrowLeft" || key === "ArrowUp") return (current - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

/**
 * Three-state theme control for the admin top bar — a WAI-ARIA radiogroup:
 * one tab stop (the checked radio), arrows move and select, the checked
 * state is `aria-checked` only (it used to carry the toggle-button pressed
 * state as well — two roles' states on one control).
 */
export function ThemeToggle() {
  // Starts "system" on the server and every first client render so hydration
  // never mismatches; the stored choice is applied a tick later. The theme
  // itself was already stamped before paint by the layout's script.
  const [choice, setChoice] = useState<AdminThemeChoice>("system");
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    setChoice(readStoredAdminTheme());
  }, []);

  function choose(next: AdminThemeChoice) {
    setChoice(next);
    applyAdminTheme(next);
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const target = nextThemeIndex(index, event.key, THEME_OPTIONS.length);
    if (target === null) return;
    event.preventDefault();
    choose(THEME_OPTIONS[target].id);
    refs.current[target]?.focus();
  }

  return (
    <div className="gt-theme-toggle" role="radiogroup" aria-label="Theme">
      {THEME_OPTIONS.map((opt, index) => {
        const checked = choice === opt.id;
        return (
          <button
            key={opt.id}
            ref={(el) => {
              refs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => choose(opt.id)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
