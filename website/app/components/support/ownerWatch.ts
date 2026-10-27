"use client";

/**
 * An expired session, noticed in ANY tab, clears the support copy in EVERY
 * tab (fix/support-retrieval-routing, from the review of PR 7007: a
 * session that simply expired sent no signal, so another open tab kept its
 * account copy in sessionStorage until it reloaded).
 *
 * Every /api/auth/me read this tab makes — the header's (useAccount), the
 * conversation's, and a re-read when a tab holding an account copy comes
 * back into view — is told to the other tabs on OWNER_CHANNEL (the owner
 * tag only: "anon" or a hash, never an address; nothing is stored). A tab
 * whose stored account copy belongs to someone who has since signed out or
 * changed (client.ownerChanged) runs the dashboard sign-out's own clear,
 * client.clearSupportCopy: both areas here, CLEARED_EVENT for this tab's
 * conversation, and the localStorage signal every other tab hears.
 */

// CommonJS interop — the rules are plain functions the unit tests run.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const client = require("@/app/lib/support/client") as {
  STORAGE_KEY: string;
  OWNER_CHANNEL: string;
  ownerChanged(previous: string | null | undefined, seen: string | null): boolean;
  copyOwner(raw: string | null): string | null;
  clearSupportCopy(win: Window, makeEvent: (type: string) => Event): void;
  ownerFromMe(me: unknown, digest: ((s: string) => Promise<string>) | null): Promise<string | null>;
  browserDigest(win: unknown): ((s: string) => Promise<string>) | null;
};
const { STORAGE_KEY, OWNER_CHANNEL, ownerChanged, copyOwner, clearSupportCopy, ownerFromMe, browserDigest } = client;

/** The owner tag of this tab's stored copy (sessionStorage holds the account copies). */
function storedOwner(): string | null {
  try {
    return copyOwner(window.sessionStorage.getItem(STORAGE_KEY));
  } catch {
    return null; // error-ok — blocked storage holds no copy
  }
}

/** A read (here or in another tab) found `seen`: clear when this tab's account copy is no longer theirs. */
export function checkOwnerSeen(seen: string | null): boolean {
  if (!ownerChanged(storedOwner(), seen)) return false;
  clearSupportCopy(window, (type) => new Event(type));
  return true;
}

let channel: BroadcastChannel | null = null;
function ownerChannel(): BroadcastChannel | null {
  if (channel || typeof BroadcastChannel !== "function") return channel;
  channel = new BroadcastChannel(OWNER_CHANNEL);
  channel.onmessage = (e: MessageEvent) => {
    checkOwnerSeen(e.data && typeof e.data.owner === "string" ? e.data.owner : null);
  };
  return channel;
}

/** This tab read /api/auth/me and found `owner` (null: cannot tell, nothing is decided). */
export function ownerSeen(owner: string | null): void {
  if (!owner) return;
  checkOwnerSeen(owner);
  try {
    ownerChannel()?.postMessage({ owner });
  } catch {
    /* error-ok — no other tab can be told; each still checks at its own next read */
  }
}

/** The same, from a parsed /api/auth/me body. */
export async function meSeen(body: unknown): Promise<void> {
  try {
    ownerSeen(await ownerFromMe(body, browserDigest(window)));
  } catch {
    /* error-ok — cannot tell who this is: nothing is decided */
  }
}

/**
 * Listen for other tabs' reads, and read again when this tab — holding an
 * account copy — comes back into view. Mounted once per page (ChatWidget,
 * in the root layout). Returns the cleanup.
 */
export function watchSupportOwner(): () => void {
  ownerChannel();
  const onVisible = () => {
    if (document.visibilityState !== "visible" || !storedOwner()) return;
    void fetch("/api/auth/me?optional=1", { cache: "no-store", credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then(meSeen)
      .catch(() => { /* error-ok — cannot tell who this is: nothing is decided */ });
  };
  document.addEventListener("visibilitychange", onVisible);
  return () => document.removeEventListener("visibilitychange", onVisible);
}
