import { salesPaused } from "./sales-pause";

/**
 * The server's read of the sales switch, for pages that render an offer.
 *
 * ONE definition: this calls the same `salesPaused()` that POST /api/checkout
 * and GET /api/sales-status call (lib/sales-pause.js), so a page can never
 * offer what the checkout refuses. Three states, never two:
 *   - "open"    sales are on sale: a price may be shown.
 *   - "paused"  the switch says paused (the default; fail-closed).
 *   - "unknown" the switch could not be read: nothing is offered.
 * Rendered per request: the root layout reads request headers for the CSP
 * nonce, so every page is already dynamic and this never bakes a build-time
 * answer into static HTML.
 */
export type ServerSalesState = "open" | "paused" | "unknown";

export function readSalesState(env: Record<string, string | undefined> = process.env): ServerSalesState {
  try {
    return salesPaused(env) ? "paused" : "open";
  } catch {
    return "unknown";
  }
}
