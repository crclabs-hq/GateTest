import Link from "next/link";
import { PaidOnly } from "../ScanCta";
import { TIERS } from "../../lib/checkout-tiers";
import { formatCents } from "../../lib/format-price";

/**
 * The pricing strip. It renders ONLY while sales are open (PaidOnly reads the
 * one server switch, lib/sales-state), so a paused production shows no price,
 * no "$" and no paid heading. Every price and name comes from the one tier
 * definition (lib/checkout-tiers.ts); nothing is typed here. The tiers
 * listed are the buyable ones; the hosted MCP subscription and the No-Slop
 * Gate have their own pages and are on /pricing.
 */
const ORDER = ["quick", "full", "scan_fix", "nuclear", "continuous", "wp_health", "web_scan"] as const;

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
                </li>
              );
            })}
            <li><span>Enterprise</span><b className="hm-by">Contact us</b></li>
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
