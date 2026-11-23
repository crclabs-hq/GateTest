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
 * issued and a DISPLAY copy of the turns, under the key the cookie policy
 * names, TAGGED WITH ITS OWNER (lib/support/client.js: "anon" or a hash of
 * the signed-in e-mail from /api/auth/me). A signed-in customer's copy —
 * the one that can hold their own account's answers — is kept in
 * sessionStorage (this tab only); a signed-out visitor's in localStorage
 * (client.storageAreaFor). It is restored only for the same owner; a copy
 * of anyone else's is removed unread, and an account copy an older build
 * left in localStorage is moved or removed (client.planLoad, which asks
 * client.shouldRemoveCopy for each area). It is cleared on sign-out
 * (CLEARED_EVENT) and when another tab clears it — and when any tab's
 * /api/auth/me read finds its account signed out or changed (ownerWatch.ts:
 * each read here is reported with ownerSeen). The server never reads
 * it — it keeps its own history (lib/support/store.js) and only ever
 * continues a conversation the same owner holds.
 *
 * The mode is shared by every surface on the page (publishMode /
 * useSupportMode): the /support header and the dashboard heading follow
 * the same mode the conversation does, a reply's own included.
 *
 * What it shows is what the server said happened: each reply carries the
 * engine's state, the model state, the citations, the ticket outcome and
 * whether a person can be offered. Nothing here composes a reassurance.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { ownerSeen } from "./ownerWatch";

// CommonJS interop — the rules are plain functions the unit tests run.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const client = require("@/app/lib/support/client") as {
  STORAGE_KEY: string;
  CLEARED_EVENT: string;
  modeOf(body: unknown): SupportMode;
  ownerFromMe(me: unknown, digest: ((s: string) => Promise<string>) | null): Promise<string | null>;
  browserDigest(win: unknown): ((s: string) => Promise<string>) | null;
  storageAreaFor(owner: string | null): StorageArea | null;
  planLoad(ctx: { localRaw: string | null; sessionRaw: string | null; owner: string | null; mode: SupportMode }): {
    copy: { conversationId: string | null; turns: Turn[]; rated: "up" | "down" | null } | null;
    writeSession: string | null;
    removeLocal: boolean;
    removeSession: boolean;
  };
  serialiseCopy(copy: { owner: string; conversationId: string | null; turns: Turn[]; rated: "up" | "down" | null }): string;
  announcement(t: Turn): string | null;
};
const { STORAGE_KEY, CLEARED_EVENT, modeOf, ownerFromMe, browserDigest, storageAreaFor, planLoad, serialiseCopy, announcement } = client;

type StorageArea = "local" | "session";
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

/**
 * The mode every surface on the page shows: set by GET /api/chat and by
 * each reply's own `mode`, so the header and the conversation never
 * disagree about what the assistant can do.
 */
let currentMode: SupportMode = "unknown";
const modeListeners = new Set<(m: SupportMode) => void>();
function publishMode(m: SupportMode) {
  if (m === currentMode) return;
  currentMode = m;
  for (const l of modeListeners) l(m);
}
function subscribe(l: (m: SupportMode) => void): () => void {
  modeListeners.add(l);
  return () => { modeListeners.delete(l); };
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
      else publishMode(m);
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

/** The mode alone, for a frame that labels itself (the dashboard heading, the /support header). */
export function useSupportMode(): SupportMode {
  // The shared mode is only ever published from effects (after hydration),
  // so a first render reads "unknown" on the server and in the browser alike.
  const [mode, setMode] = useState<SupportMode>(() => currentMode);
  useEffect(() => {
    const unsubscribe = subscribe(setMode);
    // Published between the first render and this subscription: catch up
    // to the shared mode (not the check's own answer — a reply may since
    // have reported a different one).
    void fetchMode().then(() => setMode(currentMode));
    return unsubscribe;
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

function areaStorage(area: StorageArea): Storage {
  return area === "session" ? window.sessionStorage : window.localStorage;
}

function readCopy(area: StorageArea): string | null {
  try { return areaStorage(area).getItem(STORAGE_KEY); } catch { return null; /* error-ok — blocked storage starts fresh */ }
}

function removeCopy(area: StorageArea | "both" = "both") {
  for (const a of area === "both" ? (["local", "session"] as const) : [area]) {
    try { areaStorage(a).removeItem(STORAGE_KEY); } catch { /* error-ok — blocked storage: nothing was kept */ }
  }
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
  // What a screen reader hears for the latest reply (client.announcement);
  // the transcript itself is not a live region.
  const [announce, setAnnounce] = useState("");
  const ready = useRef(false);
  const touched = useRef(false);

  const clearInMemory = useCallback(() => {
    setConversationId(null);
    setTurns([]);
    setRated(null);
    setAnnounce("");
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
      // Both areas, one plan (client.planLoad, which asks shouldRemoveCopy
      // for each): a copy this owner cannot have — another account's, one
      // left by an account that signed out since (an expired session
      // included), an untagged one, or any copy while the agent is off — is
      // removed unread, whatever the mode; an account copy in localStorage
      // is moved to sessionStorage when it is this customer's, and removed
      // from localStorage either way. With the owner unknown an anonymous
      // copy is left alone and not shown.
      const plan = planLoad({ localRaw: readCopy("local"), sessionRaw: readCopy("session"), owner: o, mode: m });
      if (plan.removeSession) removeCopy("session");
      if (plan.writeSession) {
        try { sessionStorage.setItem(STORAGE_KEY, plan.writeSession); } catch { /* error-ok — not kept, still shown this once */ }
      }
      if (plan.removeLocal) removeCopy("local");
      const copy = plan.copy;
      // A question sent before this resolved has started a new conversation.
      if (copy && !touched.current) {
        setConversationId(copy.conversationId);
        setTurns(copy.turns);
        setRated(copy.rated);
      }
      ready.current = true;
      // Told to the other tabs once this tab's own copies are settled.
      ownerSeen(o);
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
      void fetchOwner().then((o) => { setOwner(o); ownerSeen(o); });
    };
    // Another tab signed out (client.clearSupportCopy writes and removes the
    // key in localStorage so this fires): this tab's sessionStorage copy and
    // what is on screen go too.
    const onStorage = (e: StorageEvent) => {
      if (e.storageArea !== window.localStorage || e.key !== STORAGE_KEY || e.newValue !== null) return;
      clearInMemory();
      removeCopy("session");
      void fetchOwner().then((o) => { setOwner(o); ownerSeen(o); });
    };
    window.addEventListener(CLEARED_EVENT, onCleared);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CLEARED_EVENT, onCleared);
      window.removeEventListener("storage", onStorage);
    };
  }, [clearInMemory]);

  // Kept only in agent mode, only with a known owner, always tagged, in the
  // owner's area (a signed-in customer's: this tab only); an empty
  // conversation is not written at all (so a sign-out stays cleared).
  useEffect(() => {
    const area = storageAreaFor(owner);
    if (!ready.current || mode !== "agent" || !owner || !area) return;
    if (turns.length === 0 && !conversationId) return;
    try { areaStorage(area).setItem(STORAGE_KEY, serialiseCopy({ owner, conversationId, turns, rated })); } catch { /* error-ok — quota or private mode: the conversation still works, it just is not kept */ }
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
        try { const j = await res.json(); detail = typeof j?.text === "string" ? j.text : "" /* the support route's own authored text; its `error` field is never shown */; } catch { /* error-ok — the status alone is reported */ }
        const failed: Turn = { role: "assistant", failed: true, content: detail || `The support agent did not answer (HTTP ${res.status}). Try again in a moment.` };
        setTurns((prev) => [...prev, failed]);
        setAnnounce(announcement(failed) || "");
        return;
      }
      const { text: reply, meta } = await readStream(res);
      if (meta.mode === "stateless" || meta.mode === "agent") {
        setMode(meta.mode);
        publishMode(meta.mode);
        if (meta.mode === "stateless") { setConversationId(null); setRated(null); removeCopy(); }
      }
      if (meta.mode === "agent" && typeof meta.conversationId === "string") setConversationId(meta.conversationId);
      const replyTurn: Turn = {
        role: "assistant",
        content: reply || "The support agent sent an empty reply. Try again in a moment.",
        failed: !reply,
        state: meta.state,
        modelState: meta.modelState ?? null,
        citations: Array.isArray(meta.citations) ? meta.citations : [],
        ticket: meta.handoff ? meta.handoff.ticket : null,
        needsContact: Boolean(meta.needsContact),
        offerPerson: Boolean(meta.offerPerson),
      };
      setTurns((prev) => [...prev, replyTurn]);
      setAnnounce(announcement(replyTurn) || "");
    } catch { // error-ok — the turn says the agent could not be reached; a network error string is not shown
      const failed: Turn = { role: "assistant", failed: true, content: "Could not reach the support agent. Try again in a moment." };
      setTurns((prev) => [...prev, failed]);
      setAnnounce(announcement(failed) || "");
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

  return { mode, conversationId, turns, busy, rated, announce, send, rate, reset };
}
