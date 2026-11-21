// Client half of the signed /web and /wp share link (lib/web-scan-share.js is the server half).
// The link is the server-signed token in `?s=`; this file never builds or reads
// a result from the link itself. A restored result comes only from
// POST /api/web/share, which verifies the signature.

import { SHARE_RETENTION } from "@/app/lib/share-retention";
import type { ScanResult } from "./url-scan-flow-types";

export type ShareRestore =
  | { ok: true; result: ScanResult }
  | { ok: false; notice: string };

const NOTICE_INVALID = "That link is not a result GateTest signed, so it is not shown. Run a new scan below.";
const NOTICE_EXPIRED = `That shared result has expired (a link keeps its result for ${SHARE_RETENTION}). Run a new scan below.`;

/** Pushes the signed link into the address bar. Null when this result carries none (no signing key, or a restored result). */
export function pushPermalink(result: ScanResult): string | null {
  const token = result.reportUrl ? new URL(result.reportUrl).searchParams.get("s") : null;
  if (!token) return null;
  try {
    const url = `${window.location.origin}${window.location.pathname}?s=${token}`;
    window.history.replaceState({}, "", url);
    return url;
  } catch {
    return null; // error-ok — the browser refused the history write; the on-screen result stays
  }
}

/** Asks the server whether a `?s=` token is one it signed. Never throws. */
export async function restoreShared(token: string, surface: "web" | "wp"): Promise<ShareRestore> {
  try {
    const res = await fetch("/api/web/share", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ t: token, surface }),
    });
    if (res.ok) {
      const data = (await res.json()) as { result?: ScanResult };
      if (data.result) return { ok: true, result: data.result };
    }
    return { ok: false, notice: res.status === 410 ? NOTICE_EXPIRED : NOTICE_INVALID };
  } catch {
    return { ok: false, notice: "We could not check that link right now. Run a new scan below." }; // error-ok — shown to the visitor
  }
}
