import type { ReactNode } from "react";
import Link from "next/link";
import { PaidOnly } from "./ScanCta";
import { formatCents, tierPrice } from "@/app/lib/format-price";
import { NO_SLOP_GATE_USD_PER_MONTH } from "@/app/lib/no-slop-gate-product";

/**
 * The one buy link and the one price line for marketing pages, for the state
 * where paid plans are on sale.
 *
 * Both render ONLY while the server switch (lib/sales-state.ts, the same
 * `salesPaused()` that POST /api/checkout enforces) says "open", through
 * `PaidOnly`. Paused or unreadable, they render nothing: no price, no "$", no
 * "Buy". The paused wording is owned by `SalesLine` / `SalesClosedNote`, never
 * typed on a page.
 *
 * Prices come from the tier table (lib/checkout-tiers.ts) and the No-Slop
 * Gate's product file; a page never types one. Every buy link goes to the real
 * flow: /checkout?tier=<key>, which posts to POST /api/checkout, or /pricing
 * for the No-Slop Gate (its checkout is its own route).
 */
export const NO_SLOP_TIER = "no-slop-gate";

/** A tier's display price ("$99", "$49/mo") from its one home. */
export function buyPrice(tier: string): string {
  return tier === NO_SLOP_TIER ? formatCents(NO_SLOP_GATE_USD_PER_MONTH * 100, true) : tierPrice(tier);
}

/** Where a buy link for this tier goes. */
export function buyHref(tier: string): string {
  return tier === NO_SLOP_TIER ? "/pricing#pricing" : `/checkout?tier=${tier}`;
}

interface BuyLinkProps {
  tier: string;
  /** The words on the button, before the price ("Buy a Full Scan"). */
  label: ReactNode;
  className?: string;
  /** Append ", <price>" to the label. Default true. */
  price?: boolean;
}

export function BuyLink({ tier, label, className = "btn-secondary", price = true }: BuyLinkProps) {
  return (
    <PaidOnly>
      <Link href={buyHref(tier)} className={className} data-buy-tier={tier}>
        {label}{price ? `, ${buyPrice(tier)}` : ""}
      </Link>
    </PaidOnly>
  );
}

/** An inline price phrase ("from $29 per scan"); renders nothing unless sales are open. */
export function PriceNote({ tier, before = "", after = "", className }: { tier: string; before?: string; after?: string; className?: string }) {
  return (
    <PaidOnly>
      <span className={className} data-price-tier={tier}>{before}{buyPrice(tier)}{after}</span>
    </PaidOnly>
  );
}
