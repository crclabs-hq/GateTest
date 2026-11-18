/**
 * pickView — one admin read, several panels.
 *
 * Feedback and Support read ONE endpoint and draw it as several panels. Each
 * panel needs its own ReadView so it can say its own state: a section the
 * server answered with "not checked" must read "◌ Cannot tell" in its own
 * header, never "Read 3s ago" over a part that was not read (Panel.tsx).
 *
 * `pick` turns the whole answer into the one section a panel draws, or says
 * why it is not there. A failed or cannot-tell read passes through untouched;
 * a last-known read is kept only when its own section was ok.
 */

import type { AdminRead } from "../../lib/admin-fetch";
import type { OkRead, ReadView } from "../_ui/useAdminFetch";

export type Picked<S> = { ok: true; data: S } | { ok: false; reason: string };

function pickRead<T, S>(read: AdminRead<T>, pick: (data: T) => Picked<S>): AdminRead<S> {
  if (read.state !== "ok") return read;
  const picked = pick(read.data);
  return picked.ok
    ? { state: "ok", data: picked.data, meta: read.meta }
    : { state: "cannot-tell", reason: picked.reason, meta: read.meta };
}

export function pickView<T, S>(view: ReadView<T>, pick: (data: T) => Picked<S>): ReadView<S> {
  const current = view.current ? pickRead(view.current, pick) : null;
  const last = view.lastOk ? pickRead(view.lastOk, pick) : null;
  return {
    current,
    lastOk: last && last.state === "ok" ? (last as OkRead<S>) : null,
    loadingSince: view.loadingSince,
    attempts: view.attempts,
    notOkSince: view.notOkSince,
    retry: view.retry,
  };
}
