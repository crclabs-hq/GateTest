import Link from "next/link";
import { PaidOnly } from "../ScanCta";
import { BuyLink, NO_SLOP_TIER, buyPrice } from "../BuyLink";
import { TIERS } from "../../lib/checkout-tiers";
import { formatCents } from "../../lib/format-price";

/**
 * The pricing strip. It renders ONLY while sales are open (PaidOnly reads the
 * one server switch, lib/sales-state), so a paused production shows no price,
 * no "$" and no paid heading. Every price and name comes from the one tier
 * definition (lib/checkout-tiers.ts); nothing is typed here. The tiers
 * listed are the buyable ones, each with its real buy link (components/BuyLink.tsx,
 * the checkout flow that POST /api/checkout enforces). Enterprise stays a
 * conversation.
 */
const ORDER = ["quick", "full", "scan_fix", "nuclear", "continuous", "mcp", "wp_health", "web_scan"] as const;

export function HomePricing() {
  return (
    <PaidOnly>
      <section id="pricing" className="hm-section hm-price" aria-labelledby="hm-price-h">
        <div className="hm-in">
          <h2 id="hm-price-h" className="hm-h2">Pay per scan. No seat fees.</h2>
          <ul className="hm-plate hm-plist">
            {ORDER.map((key) => {
              const t = TIERS[key];
              const price = formatCents(t.priceInCents, t.recurring);
              const [amount, per] = price.split("/");
              return (
                <li key={key}>
                  <span>{t.name.split(" — ")[0]}</span>
                  <b>{amount}{per && <small>/{per}</small>}</b>
                  <BuyLink tier={key} className="hm-buy" label={`Buy ${t.name.split(" — ")[0]}`} price={false} />
                </li>
              );
            })}
            <li>
              <span>No-Slop Gate</span>
              <b>{buyPrice(NO_SLOP_TIER).split("/")[0]}<small>/mo, per org</small></b>
              <BuyLink tier={NO_SLOP_TIER} className="hm-buy" label="Buy the No-Slop Gate" price={false} />
            </li>
            <li><span>Enterprise</span><b className="hm-by">Contact us</b><Link className="hm-buy" href="/enterprise">Talk to us</Link></li>
          </ul>
          <div className="hm-price-row">
            <Link className="btn-secondary hm-btn" href="/pricing">Compare every plan</Link>
            <span><b>Free</b> on your own machine, and on every public pull request.</span>
          </div>
        </div>
      </section>
    </PaidOnly>
  );
}
