"use client";

/**
 * useLauncherAvoidance — true while the closed chat launcher should step out of
 * the way: on a phone-width viewport (< 640 px) when it would sit on top of a
 * visible, enabled control, or while a text field has focus (the on-screen
 * keyboard case). It never reflows the page; the caller fades and slides the
 * launcher instead. At 640 px and wider it is always false.
 *
 * Measured with document.elementsFromPoint on a grid over the launcher's own
 * rect (computed from its fixed insets, so a hidden, translated launcher is
 * measured where it would return to). Runs on mount, on a route change
 * (watchKey), on scroll, resize and focusin/focusout, and when the body's size
 * changes (a ResizeObserver: late content moving a control under the spot).
 * Throttled to one animation frame, passive listeners, no timers; everything
 * is removed on unmount.
 *
 * Two rules keep it calm and reachable: a launcher that has KEYBOARD focus is
 * never hidden (a pointer-initiated close returns focus to it too, and that must
 * not count) (it hides on blur if a control is still under it), and it comes
 * back only after the spot has been clear on two measures at least 150 ms
 * apart (rAF timestamps), so scrolling past a row of links does not blink it
 * (the pure decision is launcher-decision.js).
 */

import { useEffect, useRef, useState, type RefObject } from "react";
import { launcherStep } from "./launcher-decision";

const SMALL = "(max-width: 639px)";
const CONTROL =
  "input, textarea, select, button, a[href], [role=button], [contenteditable=''], [contenteditable='true']";
const TEXT_FIELD =
  "input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=reset]):not([type=image]), textarea, [contenteditable=''], [contenteditable='true']";
const GRID = 5;

function isLiveControl(node: Element, launcher: Element): boolean {
  if (launcher.contains(node)) return false;
  const control = node.closest(CONTROL);
  if (!control || launcher.contains(control)) return false;
  if (control.closest("[data-chat-widget]")) return false;
  if (control.matches(":disabled") || control.closest("[aria-disabled=true]")) return false;
  if (control.closest("[hidden], [inert], [aria-hidden=true]")) return false;
  return true;
}

function coversControl(launcher: HTMLElement): boolean {
  const cs = getComputedStyle(launcher);
  const root = document.documentElement;
  const size = launcher.offsetWidth;
  const right = parseFloat(cs.right) || 0;
  const bottom = parseFloat(cs.bottom) || 0;
  const left = root.clientWidth - right - size;
  const top = root.clientHeight - bottom - size;
  for (let i = 0; i < GRID; i += 1) {
    for (let j = 0; j < GRID; j += 1) {
      const x = left + 1 + ((size - 2) * i) / (GRID - 1);
      const y = top + 1 + ((size - 2) * j) / (GRID - 1);
      for (const node of document.elementsFromPoint(x, y)) {
        if (isLiveControl(node, launcher)) return true;
      }
    }
  }
  return false;
}

/**
 * Keyboard focus only. A tap on the panel's close button returns focus to the
 * launcher programmatically; :focus-visible follows the last input modality, so
 * that does not match, and the launcher may still step aside. An engine without
 * :focus-visible throws on the selector: treated as not keyboard-focused, which
 * hides the launcher (the safe side for the covered-control rule).
 */
function keyboardFocused(el: HTMLElement): boolean {
  if (document.activeElement !== el) return false;
  try {
    return el.matches(":focus-visible");
  } catch {
    return false;
  }
}

function textFieldFocused(): boolean {
  const el = document.activeElement;
  return !!el && el !== document.body && el.matches(TEXT_FIELD);
}

export function useLauncherAvoidance(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  watchKey: string | null = null,
): boolean {
  const [away, setAway] = useState(false);
  const awayRef = useRef(false); // survives an effect re-run (route change)

  useEffect(() => {
    if (!active) return undefined;
    let frame = 0;
    let clearSince = -1; // rAF time of the first clear measure, -1 = none yet
    const set = (v: boolean) => {
      if (v !== awayRef.current) { awayRef.current = v; setAway(v); }
    };
    const measure = (ts: number) => {
      frame = 0;
      const el = ref.current;
      if (!el) return;
      const small = window.matchMedia(SMALL).matches;
      const step = launcherStep({
        small,
        keyboardFocused: keyboardFocused(el),
        covered: small && coversControl(el),
        textField: small && textFieldFocused(),
        away: awayRef.current,
        clearSince,
        ts,
      });
      clearSince = step.clearSince;
      set(step.away);
      if (step.again) schedule(); // waiting out the clear period: one more frame, not a timer
    };
    function schedule() {
      if (!frame) frame = window.requestAnimationFrame(measure);
    }
    const opts = { passive: true } as const;
    schedule();
    window.addEventListener("scroll", schedule, { ...opts, capture: true });
    window.addEventListener("resize", schedule, opts);
    document.addEventListener("focusin", schedule);
    document.addEventListener("focusout", schedule);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(document.body);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule, { capture: true });
      window.removeEventListener("resize", schedule);
      document.removeEventListener("focusin", schedule);
      document.removeEventListener("focusout", schedule);
      observer?.disconnect();
    };
  }, [ref, active, watchKey]);

  // Never away while inactive (the panel is open).
  return active && away;
}
