"use client";

/**
 * useNow — one shared clock for every relative time on the page.
 *
 * Fifty "Read 12s ago" stamps must not mean fifty intervals: subscribers
 * share ONE 1 s interval, which runs only while something is subscribed and
 * the tab is visible, and catches up the moment the tab returns.
 *
 * During server render and hydration it returns null, so a component can
 * print an absolute time first and never mismatch the server's HTML.
 */

import { useSyncExternalStore } from "react";

const TICK_MS = 1000;
const listeners = new Set<() => void>();
let now = 0;
let timer: ReturnType<typeof setInterval> | null = null;

function emit() {
  now = Date.now();
  for (const l of listeners) l();
}

function sync() {
  const shouldRun = listeners.size > 0 && typeof document !== "undefined" && !document.hidden;
  if (shouldRun && !timer) {
    emit();
    timer = setInterval(emit, TICK_MS);
  } else if (!shouldRun && timer) {
    clearInterval(timer);
    timer = null;
  }
}

function subscribe(listener: () => void) {
  if (listeners.size === 0 && typeof document !== "undefined") document.addEventListener("visibilitychange", sync);
  listeners.add(listener);
  sync();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof document !== "undefined") document.removeEventListener("visibilitychange", sync);
    sync();
  };
}

// Stable between ticks (useSyncExternalStore compares snapshots by identity).
function getSnapshot() {
  if (now === 0) now = Date.now();
  return now;
}
const getServerSnapshot = () => null;

/** Epoch ms, refreshed every second while visible; null during server render and hydration. */
export function useNow(): number | null {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
