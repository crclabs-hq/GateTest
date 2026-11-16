import { TIERS } from "./checkout-tiers";

/**
 * Whole-cent prices as a display string. Integer arithmetic only (moneyFloat
 * gate): the dollar and cent parts are split as strings.
 */
export function formatCents(cents: number, recurring?: boolean): string {
  const whole = String(Math.trunc(cents)).padStart(3, "0");
  const dollars = whole.slice(0, -2);
  const rest = whole.slice(-2);
  const amount = rest === "00" ? dollars : `${dollars}.${rest}`;
  return `$${amount}${recurring ? "/mo" : ""}`;
}

/** A tier's price from its one home, lib/checkout-tiers.ts. */
export function tierPrice(key: string): string {
  const t = TIERS[key];
  if (!t) throw new Error(`unknown tier: ${key}`);
  return formatCents(t.priceInCents, t.recurring);
}
