import type { ReactNode } from "react";
import Link from "next/link";
import type { ServerSalesState } from "@/app/lib/sales-state";
import { SALES_GLYPH, SALES_PAUSED_LINE, SALES_UNKNOWN_LINE } from "@/app/lib/sales-pause";
import { tierPrice } from "@/app/lib/format-price";

/**
 * The pure, state-driven scan / buy call to action. It NEVER reads the env:
 * a client bundle that imported readSalesState would see an undefined
 * process.env and disagree with the server (hydration mismatch). Client trees
 * (Footer via SiteChrome) import THIS file and are handed the state; server
 * pages use ScanCta.tsx, which reads it. tests/sales-state-server-only.test.js
 * pins the boundary.
 *
 * The one scan / buy call to action for every page.
 *
 * Server-rendered from the same switch the API reads (lib/sales-state.ts), so
 * the HTML a crawler or a no-JS reader gets already says the truth:
 *   - open:    "<label> — from <price>" (price from lib/checkout-tiers.ts)
 *   - paused:  the free scan link and the paused line; no price, no "$"
 *   - unknown: the free scan link and the "cannot tell" line; nothing offered
 * Wording is reused from lib/sales-pause.js and the checkout's own closed
 * state ("Run the free scan"); this file adds no copy of its own.
 */
export const FREE_SCAN_LABEL = "Run the free scan";
export const FREE_SCAN_HREF = "/playground";

/** The sentence a closed prompt shows: paused, or "cannot tell". Nothing while open. */
export function SalesLine({ state, className = "" }: { state: ServerSalesState; className?: string }) {
  if (state === "open") return null;
  return (
    <p role="status" data-sales-gate={state} className={`flex items-start gap-2 text-sm leading-relaxed text-muted ${className}`}>
      <span aria-hidden="true" className="shrink-0 font-mono">{state === "paused" ? SALES_GLYPH.paused : SALES_GLYPH.unknown}</span>
      <span>{state === "paused" ? SALES_PAUSED_LINE : SALES_UNKNOWN_LINE}</span>
    </p>
  );
}

interface ScanCtaProps {
  /** The sales state, read once on the server and passed down. Required here: this file never reads the env. */
  state: ServerSalesState;
  /** What the button says while sales are open, before the price ("Scan My Repo"). */
  label: ReactNode;
  /** Where it goes. Defaults to the free-preview scanner. */
  href?: string;
  className?: string;
  /** Tier whose price follows the label. Defaults to the cheapest, `quick`. */
  tier?: string;
  /** "from $29" (true) or just "$29" (false). */
  from?: boolean;
}

export function ScanCta({ state, label, href = "/playground", className = "", tier = "quick", from = true }: ScanCtaProps) {
  if (state === "open") {
    return (
      <Link href={href} className={className} data-scan-cta="open">
        {label} — {from ? "from " : ""}{tierPrice(tier)}
      </Link>
    );
  }
  // Closed, the destination is always the free scanner, never a pricing anchor.
  return (
    <>
      <Link href={FREE_SCAN_HREF} className={className} data-scan-cta="closed">
        {FREE_SCAN_LABEL}
      </Link>
      <SalesLine state={state} />
    </>
  );
}

/** Children render only while sales are open: price lists and "charged at checkout" lines. */
export function PaidOnly({ state, children, closed = null }: { state: ServerSalesState; children: ReactNode; closed?: ReactNode }) {
  return state === "open" ? <>{children}</> : <>{closed}</>;
}
