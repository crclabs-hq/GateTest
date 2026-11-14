"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { refHeaders } from "@/app/lib/adoption-client";

/**
 * "Save this scan" on a free-scan result (onboarding audit 05-synthesis.md
 * §1 "Sign in" door and PR 6). The result order is: result, then save, then
 * connect. Sign-in is never the first step, and it never loses the result.
 *
 * Pressing Save posts the signed share token to /api/scans/claim:
 * - signed in: the scan is saved now;
 * - anonymous: the server parks a compact claim in an httpOnly cookie and
 *   answers the /login URL whose `next` is /playground?saved=<scanId>; the
 *   sign-in writes the row and lands back here.
 * The share token itself is too large for `next` or a cookie, so this tab
 * keeps it in sessionStorage (savedShareToken() reads it back) and the
 * landing re-renders the very same signed result. Another tab or browser
 * still gets the saved row; it just opens the dashboard instead.
 *
 * On landing, GET /api/scans/claim?id= says whether the row is really there:
 * "saved", "not saved" (with Save again) or "cannot tell" (with Retry). A
 * failure is never shown as saved.
 */

const STORAGE_PREFIX = "gatetest:save:";
const SCAN_ID_RE = /^scn_[0-9a-f]{18}$/;

/** `?saved=<scanId>` on this page, if well-formed. */
function savedParam(): string | null {
  if (typeof window === "undefined") return null;
  const id = new URLSearchParams(window.location.search).get("saved");
  return id && SCAN_ID_RE.test(id) ? id : null;
}

/**
 * The share token this tab stashed before signing in, for `?saved=<id>`.
 * /playground reads `?s=` first and this second, so the landing renders the
 * same signed result the visitor pressed Save on.
 */
export function savedShareToken(params: URLSearchParams): string | null {
  const id = params.get("saved");
  if (!id || !SCAN_ID_RE.test(id)) return null;
  try {
    return window.sessionStorage.getItem(STORAGE_PREFIX + id);
  } catch {
    return null; // error-ok — storage blocked: the landing shows the saved state without the result
  }
}

/** What GET /api/scans/claim says about this scan for whoever is signed in. */
async function claimState(id: string): Promise<"saved" | "not_saved" | "cannot_tell" | "idle"> {
  try {
    const r = await fetch(`/api/scans/claim?id=${encodeURIComponent(id)}`, { cache: "no-store" });
    const body = (await r.json().catch(() => ({}))) as { state?: string };
    if (r.ok && (body.state === "saved" || body.state === "not_saved" || body.state === "cannot_tell")) return body.state;
    if (r.status === 401) return "idle"; // signed out: offer Save, which signs in
    if (r.status === 403 && body.state === "email_not_verified") return "not_saved"; // unverified address: nothing was written
    return "cannot_tell";
  } catch {
    return "cannot_tell";
  }
}

type SaveState =
  | "idle" | "working" | "checking" | "saved" | "not_saved" | "cannot_tell"
  | "expired" | "invalid" | "unavailable" | "failed";

const MESSAGE: Partial<Record<SaveState, string>> = {
  not_saved: "Not saved to your account yet.",
  cannot_tell: "Could not confirm the save: the scan store did not answer.",
  expired: "This result is older than 48 hours, so it can no longer be saved. Run the scan again to save it.",
  invalid: "This result was not signed by GateTest, so it cannot be saved.",
  unavailable: "Saving needs sign-in, which is not switched on for this site.",
  failed: "The save did not go through. Try again.",
};

function PassMark() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" className="shrink-0 text-accent">
      <circle cx="8" cy="8" r="6" fill="currentColor" />
    </svg>
  );
}

function NotCheckedMark() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.5 2" aria-hidden="true" className="shrink-0">
      <circle cx="8" cy="8" r="6" />
    </svg>
  );
}

export default function SaveScan({ scanId, shareToken }: { scanId?: string; shareToken?: string | null }) {
  const [state, setState] = useState<SaveState>("idle");

  const check = useCallback(async (id: string) => {
    setState("checking");
    setState(await claimState(id));
  }, []);

  // Landing back from sign-in (`?saved=<this scan>`): ask whether it saved.
  useEffect(() => {
    if (scanId && savedParam() === scanId) void check(scanId);
  }, [scanId, check]);

  const save = useCallback(async () => {
    if (!scanId || !shareToken) return;
    setState("working");
    try { window.sessionStorage.setItem(STORAGE_PREFIX + scanId, shareToken); } catch { /* error-ok — storage blocked: the save still works, the landing opens without the result */ }
    try {
      const r = await fetch("/api/scans/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...refHeaders() },
        body: JSON.stringify({ t: shareToken }),
      });
      const body = (await r.json().catch(() => ({}))) as { state?: string; login?: string };
      if (body.state === "pending" && typeof body.login === "string" && body.login.startsWith("/login?")) {
        window.location.assign(body.login);
        return;
      }
      const known: SaveState[] = ["saved", "cannot_tell", "expired", "invalid", "unavailable"];
      setState(known.includes(body.state as SaveState) ? (body.state as SaveState) : "failed");
    } catch {
      setState("failed");
    }
  }, [scanId, shareToken]);

  if (!scanId) return null;

  if (!shareToken) {
    return (
      <p className="flex items-center gap-2 text-xs text-muted" data-save-state="unavailable">
        <NotCheckedMark />
        Saving this scan is not available: this server did not sign the result.
      </p>
    );
  }

  if (state === "saved") {
    return (
      <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-border px-4 py-3 text-sm" data-save-state="saved">
        <span className="flex items-center gap-2 font-semibold text-foreground"><PassMark />Saved to your dashboard</span>
        <Link href="/dashboard" className="inline-flex items-center min-h-6 text-sm text-foreground underline">Open dashboard</Link>
      </div>
    );
  }

  const message = MESSAGE[state];
  const retryable = state === "idle" || state === "working" || state === "not_saved" || state === "failed";
  const isAlert = state === "expired" || state === "invalid" || state === "unavailable" || state === "failed";
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-border px-4 py-3" data-save-state={state}>
      {retryable && (
        <button
          type="button"
          onClick={save}
          disabled={state === "working"}
          className="btn-cta inline-flex items-center justify-center min-h-11 px-4 text-sm rounded-lg disabled:opacity-60"
        >
          {state === "working" ? "Saving…" : state === "not_saved" || state === "failed" ? "Save again" : "Save this scan"}
        </button>
      )}
      {state === "cannot_tell" && (
        <button type="button" onClick={() => void check(scanId)} className="inline-flex items-center justify-center min-h-11 px-4 text-sm rounded-lg border border-border text-foreground">
          Retry
        </button>
      )}
      {state === "checking" && <span className="text-sm text-muted" role="status">Checking whether this scan is saved…</span>}
      {message ? (
        <p role={isAlert ? "alert" : "status"} className="flex items-center gap-2 text-sm text-foreground">
          {state === "cannot_tell" && <NotCheckedMark />}
          {message}
        </p>
      ) : state === "idle" ? (
        <p className="text-sm text-muted">Keep it in your dashboard. Signing in creates your account.</p>
      ) : null}
    </div>
  );
}

/**
 * `?saved=<id>` when this tab no longer holds the result (another tab, or
 * storage blocked): the result cannot be re-rendered, but the visitor still
 * learns whether the scan is in their dashboard. Renders nothing otherwise.
 */
export function SavedWithoutResult() {
  const [view, setView] = useState<{ id: string; state: "checking" | "saved" | "not_saved" | "cannot_tell" | "idle" } | null>(null);
  useEffect(() => {
    const id = savedParam();
    if (!id) return;
    let cancelled = false;
    setView({ id, state: "checking" });
    void claimState(id).then((state) => { if (!cancelled) setView({ id, state }); });
    return () => { cancelled = true; };
  }, []);
  if (!view) return null;
  const { id, state } = view;
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-border px-4 py-3 text-sm" data-save-state={state}>
      {state === "saved" ? <PassMark /> : <NotCheckedMark />}
      <span className="text-foreground">
        Scan <code className="font-mono">{id}</code>
        {state === "saved" ? " is saved to your dashboard." :
          state === "checking" ? ": checking whether it is saved…" :
          state === "cannot_tell" ? ": could not confirm the save, the scan store did not answer." :
          " is not saved. This tab no longer holds the result, so run the scan again to save it."}
      </span>
      {state === "saved" && <Link href="/dashboard" className="inline-flex items-center min-h-6 underline text-foreground">Open dashboard</Link>}
    </div>
  );
}
