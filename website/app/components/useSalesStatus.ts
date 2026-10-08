"use client";

import { useEffect, useState } from "react";

/**
 * Whether paid plans can be bought right now (GET /api/sales-status) — the
 * ONE client-side read of the sales switch in lib/sales-pause.js.
 *
 * The decision itself is enforced on the server in POST /api/checkout; pages
 * read this only to SAY "not on sale" instead of offering something that
 * would refuse. Every paid prompt on the site (prices, "Unlock", "See
 * pricing", upgrade buttons) goes through `useSalesGate()` or the
 * `<SalesGate>` component built on it, so there is one gate, not one per page.
 *
 * One request per page load: every component that mounts within the same
 * minute shares the same in-flight read. A failed read is not cached, so the
 * next mount asks again.
 */
interface SalesStatus {
  paused: boolean;
  message?: string;
}

/**
 * The four states a paid prompt can be in. Only `open` may show a price.
 * `unknown` is "cannot tell" (the status read failed), never "open": a page
 * that cannot read the switch must not offer what the server may refuse.
 */
export type SalesGateState =
  | { state: "loading" }
  | { state: "open" }
  | { state: "paused"; message?: string }
  | { state: "unknown"; reason: string };

type SalesRead = { ok: true; status: SalesStatus } | { ok: false; reason: string };

const SHARE_MS = 60_000;
let shared: { at: number; read: Promise<SalesRead> } | null = null;

function isSalesStatus(v: unknown): v is SalesStatus {
  return typeof v === "object" && v !== null && typeof (v as SalesStatus).paused === "boolean";
}

function readSalesStatus(): Promise<SalesRead> {
  const now = Date.now();
  if (shared && now - shared.at < SHARE_MS) return shared.read;
  const read: Promise<SalesRead> = fetch("/api/sales-status", { cache: "no-store" })
    .then(async (r): Promise<SalesRead> => {
      if (!r.ok) return { ok: false, reason: `HTTP ${r.status}` };
      const body: unknown = await r.json();
      return isSalesStatus(body) ? { ok: true, status: body } : { ok: false, reason: "unreadable answer" };
    })
    .catch((): SalesRead => ({ ok: false, reason: "network error" }));
  shared = { at: now, read };
  // A failure is not remembered: the next component to mount asks again.
  void read.then((r) => { if (!r.ok && shared?.read === read) shared = null; });
  return read;
}

function toGate(r: SalesRead): SalesGateState {
  if (!r.ok) return { state: "unknown", reason: r.reason };
  return r.status.paused ? { state: "paused", message: r.status.message } : { state: "open" };
}

/** The sales gate for a paid prompt: loading, open, paused or unknown. */
export function useSalesGate(): SalesGateState {
  const [gate, setGate] = useState<SalesGateState>({ state: "loading" });
  useEffect(() => {
    let cancelled = false;
    void readSalesStatus().then((r) => { if (!cancelled) setGate(toGate(r)); });
    return () => { cancelled = true; };
  }, []);
  return gate;
}

/**
 * The older shape: `null` while loading or unreadable. Kept for the callers
 * that keep their buy button in that case (the server still refuses while
 * paused). New paid prompts use `useSalesGate()`, which never shows a price
 * unless sales are known to be open.
 */
export function useSalesStatus(): SalesStatus | null {
  const gate = useSalesGate();
  if (gate.state === "open") return { paused: false };
  if (gate.state === "paused") return { paused: true, message: gate.message };
  return null;
}
