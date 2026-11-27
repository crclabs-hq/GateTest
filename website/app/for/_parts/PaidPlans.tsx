import { PaidOnly } from "@/app/components/ScanCta";
import { BuyLink, buyPrice } from "@/app/components/BuyLink";
import { TIERS } from "@/app/lib/checkout-tiers";

/**
 * The plans a country page offers beside the free scan, in the on-sale state.
 * Names and prices come from the tier table (lib/checkout-tiers.ts) through
 * BuyLink's buyPrice; the whole block sits inside PaidOnly, the one sales
 * switch, so a paused page shows none of it and no wording about why.
 * Enterprise is not here: it is contact-based (EnterpriseBand).
 */
const PLANS = ["quick", "full", "scan_fix", "nuclear", "continuous"] as const;
const BLURB: Record<(typeof PLANS)[number], string> = {
  quick: "A fast read: syntax, lint, secrets and code quality.",
  full: "Every check that applies to a repository, scan only.",
  scan_fix: "The full scan, then a tested pull request of fixes.",
  nuclear: "Diagnosis, attack chains and a board-ready report.",
  continuous: "Every push, every repository under your organisation.",
};

export function PaidPlans({ team = "team" }: { team?: string }) {
  return (
    <PaidOnly>
      <section className="fc-sec" aria-labelledby="fc-plans">
        <div className="hm-in">
          <h2 id="fc-plans" className="fc-h2 font-display">Plans for your {team}</h2>
          <p className="fc-intro">Pay per scan, not per seat. Scans are charged once, per run. Continuous is a monthly plan for every repository in your organisation.</p>
          <ul className="fc-paths" aria-label="Plans" style={{ listStyle: "none", paddingLeft: 0 }}>
            {PLANS.map((key) => (
              <li key={key} className="hm-plate fc-path">
                <p className="fc-path-tag">{TIERS[key].name}</p>
                <h3>{buyPrice(key)}</h3>
                <p>{BLURB[key]}</p>
                <BuyLink tier={key} label={`Buy ${TIERS[key].name}`} price={false} className="fc-path-go" />
              </li>
            ))}
          </ul>
        </div>
      </section>
    </PaidOnly>
  );
}
