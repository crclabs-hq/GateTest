"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { backoffDelay } from "./lib/backoff";

export const STREAM_URL = "/api/control/stream";

/** What the status bar needs. A field is undefined until the stream has actually said it. */
export interface ControlStatus {
  deploySha?: string;
  health?: string;
  queueDepth?: number;
  lastTickAt?: string;
}

export type StreamPhase = "connecting" | "open" | "reconnecting";

export interface StreamState {
  phase: StreamPhase;
  status: ControlStatus;
  /** Seconds until the next attempt while reconnecting. */
  retryInMs?: number;
}

const initial: StreamState = { phase: "connecting", status: {} };
const Ctx = createContext<StreamState>(initial);

/** Keep only well-typed fields: a malformed frame must not become a displayed value. */
export function readStatus(raw: unknown): ControlStatus {
  const o = (raw ?? {}) as Record<string, unknown>;
  const out: ControlStatus = {};
  if (typeof o.deploySha === "string") out.deploySha = o.deploySha;
  if (typeof o.health === "string") out.health = o.health;
  if (typeof o.queueDepth === "number" && Number.isFinite(o.queueDepth)) out.queueDepth = o.queueDepth;
  if (typeof o.lastTickAt === "string") out.lastTickAt = o.lastTickAt;
  return out;
}

/**
 * Provider: one EventSource per mounted console (state lives in React context,
 * never a module singleton). Reconnects with exponential backoff and resumes
 * from the last event id, passed as ?lastEventId= because a re-created
 * EventSource cannot set the Last-Event-ID header itself.
 */
export function ControlStreamProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<StreamState>(initial);

  useEffect(() => {
    let es: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let lastId = "";
    let closed = false;

    const connect = () => {
      const url = lastId ? `${STREAM_URL}?lastEventId=${encodeURIComponent(lastId)}` : STREAM_URL;
      es = new EventSource(url, { withCredentials: true });
      es.onopen = () => {
        attempt = 0;
        setState((s) => ({ ...s, phase: "open", retryInMs: undefined }));
      };
      const onFrame = (ev: MessageEvent) => {
        if (ev.lastEventId) lastId = ev.lastEventId;
        try {
          const patch = readStatus(JSON.parse(ev.data));
          setState((s) => ({ ...s, phase: "open", status: { ...s.status, ...patch } }));
        } catch {
          // Unparseable frame: ignore it. The field stays NOT CHECKED rather than guessed.
        }
      };
      es.addEventListener("status", onFrame as EventListener);
      es.onmessage = onFrame;
      es.onerror = () => {
        es?.close();
        if (closed) return;
        const wait = backoffDelay(attempt++);
        setState((s) => ({ ...s, phase: "reconnecting", retryInMs: wait }));
        timer = setTimeout(connect, wait);
      };
    };
    connect();
    return () => {
      closed = true;
      es?.close();
      if (timer) clearTimeout(timer);
    };
  }, []);

  return <Ctx.Provider value={state}>{children}</Ctx.Provider>;
}

export function useControlStream(): StreamState {
  return useContext(Ctx);
}
