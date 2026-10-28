/**
 * The browser half of `?ref=` attribution (GT-D.1).
 *
 * A visitor arrives on a link GateTest printed (`/playground?ref=badge`). The
 * page remembers that channel IN MEMORY for as long as the page lives and
 * repeats it as one request header (`x-gt-ref`) on the calls that book a funnel
 * step: a free scan, a saved scan, a checkout. Nothing is written to a cookie
 * or to browser storage, so the Cookie Policy stays true as written
 * (/legal/cookies lists strictly necessary cookies only). The cost of that
 * choice is stated, not hidden: a visitor who leaves the page and comes back
 * without the link is `unattributed`.
 *
 * The first channel seen wins until the page is reloaded.
 */

/* eslint-disable @typescript-eslint/no-require-imports */
const attribution = require("./attribution") as {
  REF_PARAM: string;
  REF_HEADER: string;
  refOf: (v: unknown) => string | null;
};
/* eslint-enable @typescript-eslint/no-require-imports */

let remembered: string | null = null;

/** The channel this page was opened with, or null. Safe to call on the server (returns null). */
export function landingRef(): string | null {
  if (remembered) return remembered;
  if (typeof window === "undefined") return null;
  try {
    remembered = attribution.refOf(new URLSearchParams(window.location.search).get(attribution.REF_PARAM));
  } catch {
    remembered = null; // error-ok: an unreadable address carries no channel
  }
  return remembered;
}

/** Spread into a fetch's `headers`: `{ "x-gt-ref": channel }`, or nothing. */
export function refHeaders(): Record<string, string> {
  const channel = landingRef();
  return channel ? { [attribution.REF_HEADER]: channel } : {};
}
