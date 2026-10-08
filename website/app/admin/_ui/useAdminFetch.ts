"use client";

/**
 * useAdminFetch — read an admin endpoint into a ReadView that <Panel>
 * renders in exactly one of its three states.
 *
 * - The read itself is adminFetch (lib/admin-fetch.ts): ok / cannot tell /
 *   failed, judged once, in one place.
 * - A failed refresh keeps the last ok read as `lastOk`, so a panel can show
 *   the last-known value WITH its provenance ("last good read 4m ago") —
 *   never as if it were current.
 * - Optional `intervalMs` re-reads while the tab is visible, paused when it
 *   is hidden, and never overlaps an in-flight read (no polling storm).
 * - Unmount or an endpoint change aborts the read in flight; a late answer
 *   for an old endpoint is dropped.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { adminFetch, type AdminRead } from "../../lib/admin-fetch";

export type OkRead<T> = Extract<AdminRead<T>, { state: "ok" }>;

export interface ReadView<T> {
  /** The most recent finished read; null until the first one finishes. */
  current: AdminRead<T> | null;
  /** The most recent ok read, kept across later failures. */
  lastOk: OkRead<T> | null;
  /** Epoch ms the in-flight read started; null when nothing is in flight. */
  loadingSince: number | null;
  /** Consecutive reads that were not ok, since the last ok one. */
  attempts: number;
  /** Epoch ms of the first read in the current not-ok run. */
  notOkSince: number | null;
  /** Read again now. Absent on a fixture view, so no Retry button is drawn that does nothing. */
  retry?: () => void;
}

export interface UseAdminFetchOptions {
  intervalMs?: number;
  timeoutMs?: number;
}

export function useAdminFetch<T = unknown>(endpoint: string, opts: UseAdminFetchOptions = {}): ReadView<T> {
  const { intervalMs, timeoutMs } = opts;
  const [view, setView] = useState<Omit<ReadView<T>, "retry">>({
    current: null,
    lastOk: null,
    loadingSince: null,
    attempts: 0,
    notOkSince: null,
  });
  const inFlight = useRef<AbortController | null>(null);
  const seq = useRef(0);

  const read = useCallback(async () => {
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    const mine = ++seq.current;
    setView((v) => ({ ...v, loadingSince: Date.now() }));
    const result = await adminFetch<T>(endpoint, { timeoutMs, signal: controller.signal });
    if (inFlight.current === controller) inFlight.current = null;
    if (result === null || mine !== seq.current) return;
    setView((v) =>
      result.state === "ok"
        ? { current: result, lastOk: result, loadingSince: null, attempts: 0, notOkSince: null }
        : {
            current: result,
            lastOk: v.lastOk,
            loadingSince: null,
            attempts: v.attempts + 1,
            notOkSince: v.notOkSince ?? result.meta.at,
          },
    );
  }, [endpoint, timeoutMs]);

  useEffect(() => {
    const seqRef = seq;
    const flightRef = inFlight;
    const first = setTimeout(() => void read(), 0);
    let poll: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (intervalMs && !poll) poll = setInterval(() => void read(), intervalMs);
    };
    const stop = () => {
      if (poll) clearInterval(poll);
      poll = null;
    };
    const onVisibility = () => {
      if (document.hidden) return stop();
      void read();
      start();
    };
    if (!document.hidden) start();
    if (intervalMs) document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearTimeout(first);
      stop();
      if (intervalMs) document.removeEventListener("visibilitychange", onVisibility);
      // Drop any answer still on its way for this endpoint, and stop the read.
      seqRef.current++;
      flightRef.current?.abort();
      flightRef.current = null;
    };
  }, [read, intervalMs]);

  const retry = useCallback(() => void read(), [read]);
  return { ...view, retry };
}
