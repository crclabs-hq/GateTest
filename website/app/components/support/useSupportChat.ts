"use client";

/**
 * The support conversation in the browser — one hook behind all three web
 * surfaces (the widget on every page, /support, the dashboard panel), so
 * they cannot drift into saying different things.
 *
 * What it keeps: the conversation id the server issued and a DISPLAY copy of
 * the turns, in this browser's localStorage under the key the cookie policy
 * already names (legal/_facts.js COOKIES: gatetest-chat-history-v1). The
 * server never reads that copy — it keeps its own history
 * (lib/support/store.js) and ignores anything but the latest message.
 *
 * What it shows is what the server said happened: each reply carries the
 * engine's state (answered / facts_only / handoff / refused / invalid), the
 * model state (off / capped / unavailable), the citations, and the ticket
 * outcome. Nothing here composes a reassurance of its own.
 */

import { useCallback, useEffect, useRef, useState } from "react";

export const STORAGE_KEY = "gatetest-chat-history-v1";

export type ReplyState = "answered" | "facts_only" | "handoff" | "refused" | "invalid";
export type ModelState = "answer" | "escalate" | "off" | "capped" | "unavailable" | null;
export type TicketState = "filed" | "failed" | "none";

export interface Citation { id: string; title: string; url: string }

export interface Turn {
  role: "user" | "assistant";
  content: string;
  state?: ReplyState;
  modelState?: ModelState;
  citations?: Citation[];
  ticket?: TicketState | null;
  needsContact?: boolean;
  failed?: boolean;
}

interface Saved { conversationId: string | null; turns: Turn[]; rated: "up" | "down" | null }

interface Meta {
  conversationId?: string;
  state?: ReplyState;
  modelState?: ModelState;
  citations?: Citation[];
  handoff?: { reason: string; ticket: TicketState } | null;
  needsContact?: boolean;
}

function load(): Saved {
  const empty: Saved = { conversationId: null, turns: [], rated: null };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    // The pre-2026-10-25 widget stored a bare array of turns and no id.
    if (Array.isArray(parsed)) return { ...empty, turns: parsed.filter(isTurn) };
    if (parsed && typeof parsed === "object") {
      return {
        conversationId: typeof parsed.conversationId === "string" ? parsed.conversationId : null,
        turns: Array.isArray(parsed.turns) ? parsed.turns.filter(isTurn) : [],
        rated: parsed.rated === "up" || parsed.rated === "down" ? parsed.rated : null,
      };
    }
  } catch { /* error-ok — unreadable or blocked storage starts a fresh conversation */ }
  return empty;
}

function isTurn(t: unknown): t is Turn {
  const v = t as Turn;
  return Boolean(v) && (v.role === "user" || v.role === "assistant") && typeof v.content === "string";
}

/** Read the route's event stream: `token` (the text), `meta`, `done`. */
async function readStream(res: Response): Promise<{ text: string; meta: Meta }> {
  const body = await res.text();
  let text = "";
  let meta: Meta = {};
  for (const block of body.split(/\r?\n\r?\n/)) {
    const event = /^event:\s*(.+)$/m.exec(block)?.[1]?.trim();
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
    if (!event || !data) continue;
    try {
      const parsed = JSON.parse(data);
      if (event === "token" && typeof parsed.text === "string") text += parsed.text;
      if (event === "meta" && parsed && typeof parsed === "object") meta = parsed;
    } catch { /* error-ok — a malformed event is skipped; an empty reply is reported below */ }
  }
  return { text, meta };
}

export function useSupportChat() {
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [rated, setRated] = useState<"up" | "down" | null>(null);
  const [busy, setBusy] = useState(false);
  const loaded = useRef(false);

  useEffect(() => {
    const s = load();
    loaded.current = true;
    // Restoring persisted browser state after mount (never during render,
    // so the server-rendered markup and the first client render agree).
    setConversationId(s.conversationId);
    setTurns(s.turns);
    setRated(s.rated);
  }, []);

  useEffect(() => {
    if (!loaded.current) return;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ conversationId, turns, rated })); } catch { /* error-ok — quota or private mode: the conversation still works, it just is not kept */ }
  }, [conversationId, turns, rated]);

  const send = useCallback(async (text: string, opts: { contactEmail?: string } = {}) => {
    const message = text.trim();
    if (!message || busy) return;
    setBusy(true);
    setTurns((prev) => [...prev, { role: "user", content: message }]);
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ message, conversationId, ...(opts.contactEmail ? { contactEmail: opts.contactEmail } : {}) }),
      });
      if (!res.ok) {
        let detail = "";
        try { const j = await res.json(); detail = j?.text || j?.error || ""; } catch { /* error-ok — the status alone is reported */ }
        setTurns((prev) => [...prev, { role: "assistant", failed: true, content: detail || `The support agent did not answer (HTTP ${res.status}). Try again in a moment.` }]);
        return;
      }
      const { text: reply, meta } = await readStream(res);
      if (meta.conversationId) setConversationId(meta.conversationId);
      setTurns((prev) => [...prev, {
        role: "assistant",
        content: reply || "The support agent sent an empty reply. Try again in a moment.",
        failed: !reply,
        state: meta.state,
        modelState: meta.modelState ?? null,
        citations: Array.isArray(meta.citations) ? meta.citations : [],
        ticket: meta.handoff ? meta.handoff.ticket : null,
        needsContact: Boolean(meta.needsContact),
      }]);
    } catch (err) {
      setTurns((prev) => [...prev, { role: "assistant", failed: true, content: `Could not reach the support agent (${err instanceof Error ? err.message : "network error"}). Try again in a moment.` }]);
    } finally {
      setBusy(false);
    }
  }, [busy, conversationId]);

  const rate = useCallback(async (rating: "up" | "down") => {
    if (!conversationId || rated) return false;
    try {
      const res = await fetch("/api/chat/rating", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ conversationId, rating }),
      });
      if (res.status === 204) { setRated(rating); return true; }
    } catch { /* error-ok — the rating control stays available; the result below says it was not recorded */ }
    return false;
  }, [conversationId, rated]);

  const reset = useCallback(() => {
    setConversationId(null);
    setTurns([]);
    setRated(null);
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* error-ok — nothing stored to clear */ }
  }, []);

  return { conversationId, turns, busy, rated, send, rate, reset };
}
