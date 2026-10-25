"use client";

/**
 * The support conversation in the browser — one hook behind all three web
 * surfaces (the widget on every page, /support, the dashboard panel), so
 * they cannot drift into saying different things.
 *
 * Mode first (the privacy gate, lib/support/chat-handler.js): GET /api/chat
 * says whether the agent is on. Off ("stateless"), every answer comes from
 * the published information only, the server keeps nothing, and so does
 * this hook — no conversation id, no browser copy, no rating, no hand-off
 * form. Each reply's own `mode` keeps the hook in step if the gate flips.
 *
 * The browser copy (agent mode only): the conversation id the server
 * issued and a DISPLAY copy of the turns, in localStorage under the key the
 * cookie policy names, TAGGED WITH ITS OWNER (lib/support/client.js: "anon"
 * or a hash of the signed-in e-mail from /api/auth/me). It is restored only
 * for the same owner; a copy of anyone else's is removed unread. It is
 * cleared on sign-out (CLEARED_EVENT) and when another tab clears it. The
 * server never reads it — it keeps its own history (lib/support/store.js)
 * and only ever continues a conversation the same owner holds.
 *
 * What it shows is what the server said happened: each reply carries the
 * engine's state, the model state, the citations, the ticket outcome and
 * whether a person can be offered. Nothing here composes a reassurance.
 */

import { useCallback, useEffect, useRef, useState } from "react";

// CommonJS interop — the rules are plain functions the unit tests run.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const client = require("@/app/lib/support/client") as {
  STORAGE_KEY: string;
  CLEARED_EVENT: string;
  modeOf(body: unknown): SupportMode;
  ownerFromMe(me: unknown, digest: ((s: string) => Promise<string>) | null): Promise<string | null>;
  browserDigest(win: unknown): ((s: string) => Promise<string>) | null;
  restoreCopy(raw: string | null, ctx: { owner: string | null; mode: SupportMode }): { conversationId: string | null; turns: Turn[]; rated: "up" | "down" | null } | null;
  shouldRemoveCopy(raw: string | null, ctx: { owner: string | null; mode: SupportMode }): boolean;
  serialiseCopy(copy: { owner: string; conversationId: string | null; turns: Turn[]; rated: "up" | "down" | null }): string;
};
const { STORAGE_KEY, CLEARED_EVENT, modeOf, ownerFromMe, browserDigest, restoreCopy, shouldRemoveCopy, serialiseCopy } = client;
export { STORAGE_KEY };

export type SupportMode = "agent" | "stateless" | "unknown";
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
  offerPerson?: boolean;
  failed?: boolean;
}

interface Meta {
  conversationId?: string | null;
  state?: ReplyState;
  modelState?: ModelState;
  citations?: Citation[];
  handoff?: { reason: string; ticket: TicketState } | null;
  needsContact?: boolean;
  offerPerson?: boolean;
  mode?: string;
}

/** GET /api/chat once per page load, shared by every surface on the page. */
let modeRequest: Promise<SupportMode> | null = null;
function fetchMode(): Promise<SupportMode> {
  if (!modeRequest) {
    modeRequest = (async () => {
      let m: SupportMode = "unknown";
      try {
        const r = await fetch("/api/chat", { cache: "no-store" });
        if (r.ok) m = modeOf(await readJson(r));
      } catch {
        m = "unknown"; // error-ok — the mode cannot be read: the page offers what the off state offers
      }
      // A failed check is asked again by the next surface, not remembered.
      if (m === "unknown") modeRequest = null;
      return m;
    })();
  }
  return modeRequest;
}

async function readJson(r: Response): Promise<unknown> {
  try {
    return await r.json();
  } catch {
    return null; // error-ok — an unreadable body reads as "cannot tell"
  }
}

/** The mode alone, for a frame that labels itself (the dashboard heading). */
export function useSupportMode(): SupportMode {
  const [mode, setMode] = useState<SupportMode>("unknown");
  useEffect(() => {
    let cancelled = false;
    void fetchMode().then((m) => { if (!cancelled) setMode(m); });
    return () => { cancelled = true; };
  }, []);
  return mode;
}

async function fetchOwner(): Promise<string | null> {
  try {
    const r = await fetch("/api/auth/me?optional=1", { cache: "no-store", credentials: "same-origin" });
    if (!r.ok) return null;
    return await ownerFromMe(await readJson(r), browserDigest(window));
  } catch {
    return null; // error-ok — cannot tell who this is: nothing is restored or kept
  }
}

function removeCopy() {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* error-ok — blocked storage: nothing was kept */ }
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
  const [mode, setMode] = useState<SupportMode>("unknown");
  const [owner, setOwner] = useState<string | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [rated, setRated] = useState<"up" | "down" | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = useRef(false);
  const touched = useRef(false);

  const clearInMemory = useCallback(() => {
    setConversationId(null);
    setTurns([]);
    setRated(null);
  }, []);

  // Mode and owner first; only then is a copy restored (or removed). This
  // runs after mount, so the server-rendered markup and the first client
  // render agree.
  useEffect(() => {
    let cancelled = false;
    void Promise.all([fetchMode(), fetchOwner()]).then(([m, o]) => {
      if (cancelled) return;
      setMode(m);
      setOwner(o);
      let raw: string | null = null;
      try { raw = localStorage.getItem(STORAGE_KEY); } catch { /* error-ok — blocked storage starts fresh */ }
      const copy = restoreCopy(raw, { owner: o, mode: m });
      // A copy this owner cannot have — another account's, one left by an
      // account that signed out since (an expired session included), an
      // untagged one, or any copy while the agent is off — is removed
      // unread, whatever the mode. With the owner unknown it is left alone
      // and not shown.
      if (shouldRemoveCopy(raw, { owner: o, mode: m })) removeCopy();
      // A question sent before this resolved has started a new conversation.
      if (copy && !touched.current) {
        setConversationId(copy.conversationId);
        setTurns(copy.turns);
        setRated(copy.rated);
      }
      ready.current = true;
    });
    return () => { cancelled = true; };
  }, []);

  // Sign-out in this tab (CLEARED_EVENT) or the copy cleared in another
  // tab: what is on screen goes with it.
  useEffect(() => {
    const onCleared = () => {
      clearInMemory();
      setOwner(null);
      // Signed out: from here on this browser's copy belongs to "anon".
      void fetchOwner().then(setOwner);
    };
    const onStorage = (e: StorageEvent) => { if (e.key === STORAGE_KEY && e.newValue === null) clearInMemory(); };
    window.addEventListener(CLEARED_EVENT, onCleared);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CLEARED_EVENT, onCleared);
      window.removeEventListener("storage", onStorage);
    };
  }, [clearInMemory]);

  // Kept only in agent mode, only with a known owner, always tagged; an
  // empty conversation is not written at all (so a sign-out stays cleared).
  useEffect(() => {
    if (!ready.current || mode !== "agent" || !owner) return;
    if (turns.length === 0 && !conversationId) return;
    try { localStorage.setItem(STORAGE_KEY, serialiseCopy({ owner, conversationId, turns, rated })); } catch { /* error-ok — quota or private mode: the conversation still works, it just is not kept */ }
  }, [mode, owner, conversationId, turns, rated]);

  const send = useCallback(async (text: string, opts: { contactEmail?: string } = {}) => {
    const message = text.trim();
    if (!message || busy) return;
    touched.current = true;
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
      if (meta.mode === "stateless" || meta.mode === "agent") {
        setMode(meta.mode);
        if (meta.mode === "stateless") { setConversationId(null); setRated(null); removeCopy(); }
      }
      if (meta.mode === "agent" && typeof meta.conversationId === "string") setConversationId(meta.conversationId);
      setTurns((prev) => [...prev, {
        role: "assistant",
        content: reply || "The support agent sent an empty reply. Try again in a moment.",
        failed: !reply,
        state: meta.state,
        modelState: meta.modelState ?? null,
        citations: Array.isArray(meta.citations) ? meta.citations : [],
        ticket: meta.handoff ? meta.handoff.ticket : null,
        needsContact: Boolean(meta.needsContact),
        offerPerson: Boolean(meta.offerPerson),
      }]);
    } catch (err) {
      setTurns((prev) => [...prev, { role: "assistant", failed: true, content: `Could not reach the support agent (${err instanceof Error ? err.message : "network error"}). Try again in a moment.` }]);
    } finally {
      setBusy(false);
    }
  }, [busy, conversationId]);

  const rate = useCallback(async (rating: "up" | "down") => {
    if (mode !== "agent" || !conversationId || rated) return false;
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
  }, [mode, conversationId, rated]);

  const reset = useCallback(() => {
    clearInMemory();
    removeCopy();
  }, [clearInMemory]);

  return { mode, conversationId, turns, busy, rated, send, rate, reset };
}
