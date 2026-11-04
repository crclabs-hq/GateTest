"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { backoffDelay } from "./lib/backoff";
import { createSseParser, readControlEvent } from "./lib/sse";

export const STREAM_URL = "/api/control/stream";

/** The control event shape (website/app/lib/control/contracts.ts ControlEvent). */
export interface ControlEvent {
  id: number;
  at: string;
  kind: string;
  actor: string;
  host: "gluecron" | "github" | null;
  data: unknown;
}

export type StreamPhase = "connecting" | "open" | "reconnecting";

export interface StreamState {
  phase: StreamPhase;
  /** The newest event received this session; null until one arrives (EMPTY, not zero). */
  lastEvent: ControlEvent | null;
  /** Why the stream could not be read, when it could not (a `not_checked` frame or a failed connect). */
  notChecked: string | null;
  retryInMs?: number;
}

const initial: StreamState = { phase: "connecting", lastEvent: null, notChecked: null };
const Ctx = createContext<StreamState>(initial);

type Patch = (fn: (s: StreamState) => StreamState) => void;

function handleFrame(f: { event: string; data: string }, set: Patch, onId: (id: number) => void) {
  if (f.event === "not_checked") {
    let reason = "the server could not read the event outbox";
    try {
      const r = (JSON.parse(f.data) as { reason?: unknown }).reason;
      if (typeof r === "string") reason = r;
    } catch {
      // keep the generic reason
    }
    set((s) => ({ ...s, notChecked: reason }));
    return;
  }
  const ev = readControlEvent(f.data);
  if (!ev) return;
  onId(ev.id);
  set((s) => ({ ...s, lastEvent: ev, notChecked: null }));
}

/** Reads one connection to its end (the server closes it at 55 s). Throws on a refused or broken connect. */
async function readOnce(lastId: number, signal: AbortSignal, set: Patch, onId: (id: number) => void) {
  const res = await fetch(STREAM_URL, {
    credentials: "same-origin",
    cache: "no-store",
    signal,
    headers: lastId > 0 ? { "Last-Event-ID": String(lastId) } : {},
  });
  if (!res.ok || !res.body) throw new Error(`stream answered ${res.status}`);
  set((s) => ({ ...s, phase: "open", notChecked: null, retryInMs: undefined }));
  const parser = createSseParser();
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    for (const f of parser.feed(value)) handleFrame(f, set, onId);
  }
}

/**
 * Provider: one stream per mounted console, in React context (no module
 * singleton). A closed or failed connection reconnects with exponential
 * backoff and resumes after the last event id via the Last-Event-ID header.
 */
export function ControlStreamProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<StreamState>(initial);

  useEffect(() => {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastId = 0;
    let attempt = 0;

    const connect = async () => {
      let failure: string | null = null;
      try {
        await readOnce(lastId, ctl.signal, setState, (id) => (lastId = Math.max(lastId, id)));
        attempt = 0;
      } catch (err) {
        if (ctl.signal.aborted) return;
        failure = err instanceof Error ? err.message : "stream failed";
        attempt += 1;
      }
      const wait = backoffDelay(Math.max(0, attempt - 1));
      setState((s) => ({ ...s, phase: "reconnecting", retryInMs: wait, notChecked: failure ?? s.notChecked }));
      timer = setTimeout(connect, wait);
    };
    void connect();
    return () => {
      ctl.abort();
      if (timer) clearTimeout(timer);
    };
  }, []);

  return <Ctx.Provider value={state}>{children}</Ctx.Provider>;
}

export function useControlStream(): StreamState {
  return useContext(Ctx);
}
