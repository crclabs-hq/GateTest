import { customerApiError } from "@/app/lib/api-error";

// A request that gives up and says so. One import (api-error.js, plain CommonJS) so the tests load the exact
// code the pages run. Every browser fetch on the scan pages carries a timeout
// signal: a hung connection used to leave "Loading…" on screen for ever (the
// page had no state for "we asked and nothing came back").

/** The wait (ms) each kind of request is given before the page shows a retry. */
export const TIMEOUT_MS = {
  /** A status read is one small query. */
  status: 15_000,
  /** The hosted run and fix routes allow 300 s on the server (maxDuration); the page waits a little longer than that. */
  longRun: 310_000,
  /** The free web scan route allows 30 s. */
  urlScan: 40_000,
  /** The free preview route allows 15 s. */
  preview: 20_000,
  /** Creating a checkout session. */
  checkout: 30_000,
} as const;

/** The `signal` for a fetch: aborts after `ms` with a TimeoutError. */
export function timeoutSignal(ms: number): AbortSignal {
  return AbortSignal.timeout(ms);
}

/** True for the error `timeoutSignal` (or any abort) produces. */
export function isTimeout(err: unknown): boolean {
  const name = typeof err === "object" && err !== null ? (err as { name?: unknown }).name : undefined;
  return name === "TimeoutError" || name === "AbortError";
}

/**
 * The sentence a page shows for a failed request. A timeout is named; anything else is the page's own authored sentence:
 * the browser's error text ("socket hang up", "Failed to fetch", a parser message) is never printed (routed through
 * `customerApiError`, api-error.js, the one definition of what a page may say about an error).
 */
export function requestErrorMessage(err: unknown, what: string): string {
  if (isTimeout(err)) return `${what} did not finish: the server did not answer in time.`;
  return customerApiError(null, `${what} did not finish. Check your connection and try again.`);
}
