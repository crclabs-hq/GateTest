import { TIERS } from "../../lib/checkout-tiers";
import { SalesPausedNotice } from "./SalesPausedNotice";
import { FREE_PUBLIC_REPOS_LINE } from "../../lib/free-public-repos";
import Link from "next/link";
import { NO_SLOP_GATE_USD_PER_MONTH, NO_SLOP_GATE_NAME, NO_SLOP_GATE_CHECKS } from "../../lib/no-slop-gate-product";

/**
 * Pricing as a table, every number imported from the checkout definition
 * (website/app/lib/checkout-tiers.ts) so the page cannot drift from what
 * Stripe charges.
 */
// Integer formatting only: the tier prices are whole cents and stay that way.
// No float arithmetic on money (moneyFloat gate), so the dollar and cent parts
// are split as strings.
function price(cents: number, recurring?: boolean) {
  const whole = String(Math.trunc(cents)).padStart(3, "0");
  const dollars = whole.slice(0, -2);
  const rest = whole.slice(-2);
  const amount = rest === "00" ? dollars : `${dollars}.${rest}`;
  return `$${amount}${recurring ? "/mo" : ""}`;
}

export function Pricing() {
  const rows = Object.entries(TIERS).map(([key, t]) => ({
    key,
    name: t.name,
    price: price(t.priceInCents, t.recurring),
    kind: t.recurring ? "subscription" : t.target === "url" ? "one-time · live site" : "one-time · repository",
    modules: t.modules,
    description: t.description,
  }));

  return (
    <div className="overflow-x-auto">
      <SalesPausedNotice />
      <table className="v2-table v2-table-stack">
        <thead>
          <tr>
            <th>Tier</th>
            <th>Price</th>
            <th>Billing</th>
            <th>Scope</th>
            <th>What you get</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td data-label="Tier" className="whitespace-nowrap font-medium">{r.name}</td>
              <td data-label="Price" className="v2-mono whitespace-nowrap">{r.price}</td>
              <td data-label="Billing" className="text-[var(--v2-muted)]">{r.kind}</td>
              <td data-label="Scope" className="text-[var(--v2-muted)]">{r.modules}</td>
              <td data-label="What you get" className="text-[var(--v2-muted)] min-w-56">{r.description}</td>
            </tr>
          ))}
          {/* The No-Slop Gate has its own checkout (per org, key-based), so it is not a TIERS row; its price is the one constant. */}
          <tr data-no-slop-gate>
            <td data-label="Tier" className="whitespace-nowrap font-medium">{NO_SLOP_GATE_NAME.replace(/^GateTest /, "")}</td>
            <td data-label="Price" className="v2-mono whitespace-nowrap">${NO_SLOP_GATE_USD_PER_MONTH}/mo</td>
            <td data-label="Billing" className="text-[var(--v2-muted)]">subscription · per org</td>
            <td data-label="Scope" className="text-[var(--v2-muted)]">no-slop suite</td>
            <td data-label="What you get" className="text-[var(--v2-muted)] min-w-56">
              One key for every repo in your org. Checks: {NO_SLOP_GATE_CHECKS.join("; ").toLowerCase()}. Included in Full, Scan + Fix, Forensic and Continuous.{" "}
              <Link href="/no-slop" className="inline-flex items-center min-h-6 text-accent hover:underline">Details</Link>
            </td>
          </tr>
          <tr>
            <td data-label="Tier" className="font-medium">Enterprise</td>
            <td data-label="Price" className="v2-mono">contact</td>
            <td data-label="Billing" className="text-[var(--v2-muted)]">invoiced</td>
            <td data-label="Scope" className="text-[var(--v2-muted)]">same engine</td>
            <td data-label="What you get" className="text-[var(--v2-muted)]">custom scan volume, raised AI-review budget, priority support, invoicing on your terms</td>
          </tr>
        </tbody>
      </table>
      <p className="mt-4 v2-kicker" data-free-public-repos>{FREE_PUBLIC_REPOS_LINE}</p>
      <p className="mt-4 v2-kicker">Charged at checkout, no seats, no minimum. The engine is free to run yourself; hosted runs are what is billed.</p>
    </div>
  );
}
